'use strict'

/**
 * gh-proxy —— GitHub 文件加速（纯下载版 / 多平台通用）
 *
 * 唯一能力：加速下载 GitHub 上的文件。
 *
 *   https://<你的域名>/https://github.com/owner/repo/releases/download/v1.0/file.zip
 *   https://<你的域名>/https://github.com/owner/repo/archive/refs/heads/main.zip
 *   https://<你的域名>/https://github.com/owner/repo/blob/main/README.md
 *   https://<你的域名>/https://raw.githubusercontent.com/owner/repo/main/file.txt
 *   https://<你的域名>/https://gist.githubusercontent.com/user/id/raw/file.txt
 *
 * 已适配三个平台，见文件末尾「平台入口」段落：
 *   - Cloudflare Workers          addEventListener / ESM export default 都支持
 *   - 腾讯云 EdgeOne Edge Functions export default onRequest(context)
 *   - 阿里云 ESA 边缘函数           export default { async fetch(request) }
 *
 * 思路来自 hunshcn/gh-proxy（MIT，Copyright (c) 2020 hunshcn），逻辑重写。
 */

/* ================================ 配置 ================================ */

const CONFIG = {
  /** 路由前缀。Worker 挂在 example.com/gh/* 下时改成 '/gh/' */
  PREFIX: '/',

  /** 下载时是否剥离 Cookie / Authorization，避免把用户凭证带给上游 */
  STRIP_CREDENTIALS: true,

  /** 内部跟随重定向的最大跳数。
   *  阿里云 ESA 单次执行只有 4 次 fetch，留余量 → 建议设为 2 */
  MAX_HOPS: 3,

  /** 上游请求失败时的重试次数（不含首次）。
   *  Cloudflare / EdgeOne 可设 1~2；阿里云 ESA 必须设 0，否则会和跳转抢子请求额度 */
  RETRIES: 1,

  /** blob / raw 是否改走 jsDelivr（0 = 关闭，直连 GitHub） */
  JSDELIVR: 0,

  /** 首页静态资源主机；留空使用内置页面 */
  ASSET_ROOT: '',

  /** 是否在错误页展示诊断信息（生产建议 false） */
  SHOW_DIAGNOSTICS: false,

  /** 只放行这些仓库（owner/repo，大小写不敏感）。空数组 = 不限制。 */
  ALLOWED_REPOS: [
    'RinLit-233-shiroko/Class-Widgets-2',
  ],
}

/* 可识别的 GitHub 下载链接形态。
 * 统一用 [^/]+ 而非 .+?，避免跨路径段回溯。 */
const RELEASE_PATTERNS = [
  { kind: 'release', re: /^(?:https?:\/\/)?github\.com\/[^/]+\/[^/]+\/(?:releases|archive)\/.*$/i },
  { kind: 'git', re: /^(?:https?:\/\/)?github\.com\/[^/]+\/[^/]+\/(?:info|git-).*$/i },
  { kind: 'tags', re: /^(?:https?:\/\/)?github\.com\/[^/]+\/[^/]+\/tags.*$/i },
  { kind: 'suites', re: /^(?:https?:\/\/)?github\.com\/[^/]+\/[^/]+\/suites\/.*$/i },
  { kind: 'blob', re: /^(?:https?:\/\/)?github\.com\/[^/]+\/[^/]+\/(?:blob|raw)\/.*$/i },
  { kind: 'gist', re: /^(?:https?:\/\/)?gist\.(?:githubusercontent|github)\.com\/[^/]+\/[^/]+\/.*$/i },
  { kind: 'rawhost', re: /^(?:https?:\/\/)?raw\.(?:githubusercontent|github)\.com\/[^/]+\/[^/]+\/[^/]+\/.*$/i },
]

/** 允许回源的上游主机（防止变成开放代理） */
const UPSTREAM_HOSTS = [
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'gist.githubusercontent.com',
  'gist.github.com',
  'media.githubusercontent.com',
  'git-lfs.github.com',
  'avatars.githubusercontent.com',
  'user-images.githubusercontent.com',
  'camo.githubusercontent.com',
  'github.githubassets.com',
  'cdn.jsdelivr.net',
]

const ALLOWED_HOSTS = new Set(UPSTREAM_HOSTS)

/** 逐跳头 + 边缘注入头，不能透传给上游 */
const DROP_HEADERS = [
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker',
  'cf-ew-via', 'cdn-loop', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip',
  'accept-encoding', // 让上游返回明文，避免压缩流与响应头不一致
]

/** @type {ResponseInit} */
const PREFLIGHT_INIT = {
  status: 204,
  headers: new Headers({
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': '*',
    'access-control-max-age': '1728000',
  }),
}

/* ================================ 入口 ================================ */

/**
 * 平台无关的核心处理函数。三个平台的适配层都只调用它。
 * @param {Request} req
 * @returns {Promise<Response>}
 */
async function handle(req) {
  try {
    const url = new URL(req.url)
    const pathname = url.pathname

    // 表单 ?q= → 301 到路径式，兼容老链接。
    // 必须放在静态资源判断之前：`/?q=...` 的 pathname 仍是 '/'，否则会被首页吃掉。
    const q = url.searchParams.get('q')
    if (q) {
      return Response.redirect(new URL('/' + stripScheme(q.trim()), url.origin).href, 301)
    }

    // 首页与静态资源
    if (pathname === '/' || pathname === '/index.html' ||
        pathname === '/favicon.png' || pathname === '/favicon.ico' ||
        pathname === '/robots.txt') {
      return serveAsset(req, pathname === '/' ? '/index.html' : pathname)
    }

    // CORS 预检
    if (req.method === 'OPTIONS' && req.headers.has('access-control-request-headers')) {
      return new Response(null, PREFLIGHT_INIT)
    }

    // 取出前缀后面的原始地址
    let raw = pathname + url.search
    if (CONFIG.PREFIX !== '/') {
      if (!raw.startsWith(CONFIG.PREFIX)) return notFound()
      raw = raw.slice(CONFIG.PREFIX.length)
    } else {
      raw = raw.slice(1)
    }
    // 边缘节点会把路径里的 // 合并成 /，这里补回来
    raw = raw.replace(/^https?:\/{1,2}/i, 'https://')

    const kind = matchKind(raw)
    if (!kind) return notFound(explainUnsupported(raw))

    let target = raw
    if (!/^https?:\/\//i.test(target)) target = 'https://' + target

    if (kind === 'blob') {
      if (CONFIG.JSDELIVR) return Response.redirect(jsdelivrBlobUrl(target), 302)
      target = target.replace('/blob/', '/raw/')
    }
    if (kind === 'rawhost' && CONFIG.JSDELIVR) {
      return Response.redirect(jsdelivrRawUrl(target), 302)
    }

    const targetUrl = safeUrl(target)
    if (!targetUrl) return makeRes('Bad Request: 无法解析目标地址', 400)
    if (!isRepoAllowed(targetUrl)) return notFound(explainRepoDenied(targetUrl))

    return proxy(req, targetUrl, 0)
  } catch (err) {
    // 只记日志，不把堆栈回显给客户端
    console.error('gh-proxy error:', (err && err.stack) || err)
    return makeRes('Bad Gateway', 502)
  }
}

/**
 * 判定路径属于哪种 GitHub 资源
 * @param {string} raw
 * @returns {string|null}
 */
function matchKind(raw) {
  for (const item of RELEASE_PATTERNS) {
    if (item.re.test(raw)) return item.kind
  }
  return null
}

/**
 * 对「是 GitHub 链接但不支持」的情况给出更具体的原因，
 * 与前端 index.html 的校验文案保持一致。
 * @param {string} raw
 * @returns {string}
 */
function explainUnsupported(raw) {
  const v = stripScheme(raw).replace(/^\/+/, '')

  // 非 GitHub 域名
  if (!/^(?:github\.com|gist\.(?:githubusercontent|github)\.com|raw\.(?:githubusercontent|github)\.com)\//i.test(v)) {
    return '只支持 github.com、raw.githubusercontent.com、gist.githubusercontent.com 的链接。'
  }
  if (/^github\.com\/[^/]+\/[^/]+\/?$/.test(v)) {
    return '这是仓库首页，不是文件。请打开具体文件，或改用 archive 链接下载整个项目。'
  }
  if (/^github\.com\/[^/]+\/?$/.test(v)) {
    return '这是用户主页，请提供具体的文件链接。'
  }
  if (/\/tree\//i.test(v)) {
    return '不支持文件夹浏览。请用 archive 链接下载整个项目，或点击具体文件。'
  }
  if (/(?:issues|pull|discussions)\//i.test(v)) {
    return 'issues / PR / discussions 不是文件，无法下载。'
  }
  return '无法识别的 GitHub 链接，需要包含 releases、archive、blob、raw 或 gist。'
}

/* ============================== 代理核心 ============================== */

/**
 * @param {Request} req
 * @param {URL} targetUrl
 * @param {number} hops
 * @returns {Promise<Response>}
 */
async function proxy(req, targetUrl, hops) {
  if (hops > CONFIG.MAX_HOPS) return makeRes('Too Many Redirects', 508)
  if (!isAllowed(targetUrl)) return notFound('目标域名不在允许列表内')
  if (!isRepoAllowed(targetUrl)) return notFound(explainRepoDenied(targetUrl))

  const headers = new Headers(req.headers)
  for (const name of DROP_HEADERS) headers.delete(name)

  if (CONFIG.STRIP_CREDENTIALS) {
    headers.delete('cookie')
    headers.delete('authorization')
  }
  headers.set('referer', targetUrl.href)

  /** @type {RequestInit} */
  const init = {
    method: req.method,
    headers,
    redirect: 'manual',
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
  if (hasBody && req.body) init.body = req.body

  let res
  try {
    res = await fetchWithRetry(targetUrl.href, init, hasBody)
  } catch (err) {
    // 记下真实错误，便于诊断（以前这里 catch{} 吞掉了，完全查不出原因）
    const reason = describeFetchError(err)

    console.error('[gh-proxy] upstream failed:', targetUrl.href, '-', reason)
    return errorPage({
      title: '无法连接到 GitHub',
      message: `请求上游时网络出错：${reason}`,
      hint: '该域名在当前网络环境可能不可达。raw.githubusercontent.com 在部分网络下会被阻断，可换用 release 或 archive 链接。',
      detail: CONFIG.SHOW_DIAGNOSTICS ? `${targetUrl.hostname} · ${reason}` : '',
      status: 502,
    })
  }

  /* ---- 重定向：内部跟随，浏览器只看到最终字节 ---- */
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location')
    const next = location ? safeUrl(location, targetUrl) : null

    if (next && !hasBody && isAllowed(next) && hops < CONFIG.MAX_HOPS) {
      return proxy(req, next, hops + 1)
    }

    // 无法跟随（跳出白名单 / 带 body / 超跳数）→ 把 3xx 原样交还
    const redirectHeaders = new Headers(res.headers)
    redirectHeaders.set('access-control-allow-origin', '*')
    return new Response(null, { status: res.status, headers: redirectHeaders })
  }

  /* ---- 正常响应 ---- */
  return toClientResponse(req, res)
}

/**
 * 把上游响应转成回给客户端的响应。
 *
 * @param {Request} req
 * @param {Response} res
 * @returns {Response}
 */
function toClientResponse(req, res) {
  const outHeaders = new Headers(res.headers)
  outHeaders.delete('content-security-policy')
  outHeaders.delete('content-security-policy-report-only')
  outHeaders.delete('clear-site-data')
  outHeaders.delete('x-frame-options')
  // fetch() 拿到的 body 已被运行时解压，但上游头仍带 gzip 声明与压缩后长度。
  // 原样透传会让浏览器按压缩流解析明文 → 乱码 / Parse Error，必须剥掉。
  outHeaders.delete('content-encoding')
  outHeaders.delete('content-length')
  outHeaders.set('access-control-allow-origin', '*')
  outHeaders.set('access-control-expose-headers', '*')

  // Set-Cookie 剥掉 Domain，否则浏览器会拒绝写入
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  if (cookies.length) {
    outHeaders.delete('set-cookie')
    for (const c of cookies) {
      outHeaders.append('set-cookie', c.replace(/;\s*domain=[^;]*/gi, ''))
    }
  }

  // 流式透传：不 await 整个 body，避免大文件撑爆内存 / 触发网关首字节超时
  const body = (res.status === 204 || res.status === 304 || req.method === 'HEAD') ? null : res.body

  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: outHeaders,
  })
}

/**
 * 带重试的上游请求。
 * 只对「无 body 的幂等请求」重试，且重试次数可配为 0（阿里云 ESA 只有 4 次
 * 子请求预算，应将其设为 0 以免吃掉跳转额度）。
 *
 * @param {string} href
 * @param {RequestInit} init
 * @param {boolean} hasBody
 * @returns {Promise<Response>}
 */
async function fetchWithRetry(href, init, hasBody) {
  const retries = hasBody ? 0 : Math.max(0, CONFIG.RETRIES | 0)
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetch(href, init)
    } catch (err) {
      lastErr = err
      // 最后一次不再等待
      if (attempt < retries) await sleep(150 * (attempt + 1))
    }
  }
  throw lastErr
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/* ============================== 错误诊断 ============================== */

/**
 * 把 fetch 拋出的错误翻译成人能看懂的一句话。
 * @param {any} err
 * @returns {string}
 */
function describeFetchError(err) {
  if (!err) return '未知错误'
  const cause = err.cause || err
  const code = cause && (cause.code || cause.errno)
  const msg = (cause && cause.message) || err.message || String(err)

  const map = {
    ECONNRESET: '连接被重置（该域名在当前网络被阻断）',
    ENOTFOUND: '域名解析失败',
    ETIMEDOUT: '连接超时',
    ECONNREFUSED: '连接被拒绝',
    EHOSTUNREACH: '主机不可达',
    ENETUNREACH: '网络不可达',
    CERT_HAS_EXPIRED: '上游证书过期',
    UND_ERR_CONNECT_TIMEOUT: '连接超时',
    UND_ERR_SOCKET: '连接被上游关闭',
  }

  if (code && map[code]) return map[code]
  if (/timeout/i.test(msg)) return '连接超时'
  if (/certificate/i.test(msg)) return '上游证书校验失败'
  if (/fetch failed/i.test(msg)) return '网络连接失败'

  // 未知错误：只回显「像网络错误码」的内容（全大写短 token），
  // 其余一律归为泛化描述，避免把内部细节透给客户端。
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(msg)) return msg
  return '网络请求异常'
}

/* ================================ 工具 ================================ */

/** @param {string} s */
function stripScheme(s) {
  return s.replace(/^https?:\/\//i, '')
}

/**
 * @param {string} str
 * @param {URL|string} [base]
 * @returns {URL|null}
 */
function safeUrl(str, base) {
  try {
    return base ? new URL(str, base) : new URL(str)
  } catch {
    return null
  }
}

/** @param {URL} u */
function isAllowed(u) {
  return u.protocol === 'https:' && ALLOWED_HOSTS.has(u.hostname.toLowerCase())
}

/**
 * 从路径里取 owner/repo；非仓库类地址返回 null。
 * @param {URL} u
 * @returns {string|null}
 */
function repoOf(u) {
  const host = u.hostname.toLowerCase()
  if (host !== 'github.com' && host !== 'raw.githubusercontent.com' && host !== 'codeload.github.com') {
    return null
  }
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length < 2) return null
  return (parts[0] + '/' + parts[1]).toLowerCase()
}

/**
 * 仓库白名单校验。gist 没有 owner/repo 结构，白名单开启时一律拒绝。
 * @param {URL} u
 */
function isRepoAllowed(u) {
  const list = CONFIG.ALLOWED_REPOS
  if (!list || list.length === 0) return true

  const host = u.hostname.toLowerCase()
  if (host === 'gist.github.com' || host === 'gist.githubusercontent.com') return false

  const repo = repoOf(u)
  if (!repo) return true
  return list.some(r => r.toLowerCase() === repo)
}

/** @param {URL} u */
function explainRepoDenied(u) {
  const repo = repoOf(u)
  return repo
    ? `仓库 ${repo} 不在白名单内。`
    : '该地址不在白名单内。'
}

/** @param {string} url */
function jsdelivrBlobUrl(url) {
  return url
    .replace('/blob/', '@')
    .replace(/^(?:https?:\/\/)?github\.com/i, 'https://cdn.jsdelivr.net/gh')
}

/** @param {string} url */
function jsdelivrRawUrl(url) {
  // 用捕获组替代后行断言，兼容只认 ES6 的运行时
  return url.replace(
    /^(https?:\/\/)?raw\.(?:githubusercontent|github)\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.*)$/i,
    'https://cdn.jsdelivr.net/gh/$2/$3@$4/$5'
  )
}

/**
 * @param {any} body
 * @param {number} [status]
 * @param {Record<string,string>} [headers]
 */
function makeRes(body, status = 200, headers = {}) {
  headers['access-control-allow-origin'] = '*'
  return new Response(body, { status, headers })
}

/** @param {string} [reason] */
function notFound(reason) {
  return errorPage({
    title: '不支持的链接',
    message: reason || '这个地址不是可识别的 GitHub 文件链接。',
    hint: '请粘贴完整的 GitHub 文件地址，例如 release 附件、源码包、或 raw 文件。',
    status: 404,
    showExamples: true,
  })
}

/**
 * 首页 / 静态资源
 * @param {Request} req
 * @param {string} path
 */
async function serveAsset(req, path) {
  if (CONFIG.ASSET_ROOT) {
    try {
      const res = await fetch(CONFIG.ASSET_ROOT.replace(/\/+$/, '') + path, {
        headers: { 'user-agent': req.headers.get('user-agent') || '' },
      })
      if (res.ok) {
        const headers = new Headers(res.headers)
        headers.set('cache-control', 'public, max-age=300')
        headers.set('access-control-allow-origin', '*')
        return new Response(res.body, { status: 200, headers })
      }
    } catch {
      // 落到内置页面
    }
  }
  if (path === '/index.html') {
    return new Response(LANDING_HTML, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
    })
  }
  return notFound()
}

/* ============================ 错误提示页 ============================ */

/**
 * 统一的错误提示页（HTML，风格与首页一致）
 * @param {{title:string, message:string, hint?:string, detail?:string, status:number, showExamples?:boolean}} o
 * @returns {Response}
 */
function errorPage(o) {
  const esc = (t) => String(t == null ? '' : t)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

  const examples = [
    ['release 附件', 'https://github.com/owner/repo/releases/download/v1.0/file.zip'],
    ['源码包', 'https://github.com/owner/repo/archive/refs/heads/main.zip'],
    ['单文件', 'https://github.com/owner/repo/blob/main/README.md'],
    ['raw 文件', 'https://raw.githubusercontent.com/owner/repo/main/file.txt'],
  ]

  const exampleHtml = o.showExamples
    ? `<div class="examples">${examples.map(([label, url]) =>
        `<div class="ex"><span class="ex-label">${esc(label)}</span><code>${esc(url)}</code></div>`
      ).join('')}</div>`
    : ''

  const detailHtml = o.detail
    ? `<p class="detail">${esc(o.detail)}</p>`
    : ''

  const html = `<!DOCTYPE html>
<html lang="zh-Hans">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(o.title)} · GitHub 文件加速</title>
<style>
  :root{--bg:#fff;--fg:#27272a;--muted:#71717a;--accent:#00bfb3;--card:#fff;--line:#e4e4e7;--code:#f4f4f5;--danger:#e5484d}
  [data-theme=dark]{--bg:#18181b;--fg:#f4f4f5;--muted:#a1a1aa;--accent:#00d9cc;--card:#27272a;--line:#3f3f46;--code:#3f3f46;--danger:#ff6369}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;
       font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;
       background:var(--bg);color:var(--fg);line-height:1.6}
  .box{width:100%;max-width:620px}
  .badge{display:inline-flex;align-items:center;gap:.4rem;font-size:.8rem;font-weight:600;
         color:var(--danger);background:color-mix(in srgb,var(--danger) 12%,transparent);
         padding:.3rem .7rem;border-radius:999px;margin-bottom:1rem}
  h1{font-size:clamp(1.3rem,4.5vw,1.7rem);margin:0 0 .6rem;letter-spacing:-.01em}
  .msg{margin:0 0 .8rem;color:var(--fg);font-size:clamp(.95rem,3.5vw,1.05rem)}
  .hint{margin:0 0 1.4rem;color:var(--muted);font-size:.9rem}
  .detail{margin:0 0 1.4rem;padding:.6rem .8rem;background:var(--code);border-radius:8px;
          font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem;color:var(--muted);word-break:break-all}
  .examples{border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--card)}
  .ex{display:flex;gap:.8rem;padding:.7rem .9rem;border-bottom:1px solid var(--line);align-items:baseline}
  .ex:last-child{border-bottom:0}
  .ex-label{flex:0 0 5.5em;font-size:.8rem;color:var(--muted)}
  .ex code{flex:1;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.78rem;
           color:var(--fg);word-break:break-all}
  .actions{margin-top:1.5rem;display:flex;gap:.8rem;flex-wrap:wrap}
  .btn{display:inline-block;padding:.65rem 1.3rem;border-radius:9px;text-decoration:none;font-size:.9rem;
       font-weight:500;transition:filter .15s}
  .btn:hover{filter:brightness(.92)}
  .btn-primary{background:var(--accent);color:#fff}
  .btn-ghost{border:1px solid var(--line);color:var(--fg)}
  footer{margin-top:2rem;font-size:.78rem;color:var(--muted)}
  footer a{color:var(--accent);text-decoration:none}
</style>
</head>
<body>
<div class="box">
  <div class="badge">HTTP ${esc(o.status)}</div>
  <h1>${esc(o.title)}</h1>
  <p class="msg">${esc(o.message)}</p>
  ${o.hint ? `<p class="hint">${esc(o.hint)}</p>` : ''}
  ${detailHtml}
  ${exampleHtml}
  <div class="actions">
    <a class="btn btn-primary" href="/">返回首页</a>
    <a class="btn btn-ghost" href="https://github.com" rel="noopener noreferrer" target="_blank">去 GitHub</a>
  </div>
  <footer>GitHub 文件加速 · 支持 release / archive / blob / raw / gist</footer>
</div>
<script>
  try{var t=localStorage.getItem('theme');
    if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme:dark)').matches))
      document.documentElement.setAttribute('data-theme','dark');
  }catch(e){}
</script>
</body>
</html>`

  return new Response(html, {
    status: o.status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/* ==== BEGIN GENERATED: index.html（由 build.mjs 生成，勿手改） ==== */
const LANDING_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="用于我自己项目 Release 包等的下载接口。">
  <title>统一下载接口 · RinLit</title>
  <link rel="icon" href="https://rinlit.cn/favicon.ico">
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --text: #2b2a33;
      --muted: #6b687d;
      --accent: #695cb0;
      --surface: #f5f4f8;
      --border: #e1dfea;
      --error: #b93636;
      font-family: "Sarasa UI SC", "Sarasa SC", Geist, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101216;
        --text: #e7e6f0;
        --muted: #a39fbf;
        --accent: #ac9fe1;
        --surface: #1d1c25;
        --border: #322e40;
        --error: #f18c8c;
      }
      .logo.logo-light { display: none; }
      .logo.logo-dark { display: block; }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 1.7;
    }
    main {
      width: min(100%, 688px);
      min-width: 0;
      margin: auto;
      padding: 72px 24px;
    }
    .logo { display: block; width: 100px; height: 38px; object-fit: contain; object-position: left; }
    .logo-dark { display: none; }
    h1 { margin: 28px 0 8px; font-size: 28px; font-weight: 600; letter-spacing: -0.025em; }
    p { margin: 0; }
    .description { color: var(--muted); }
    .endpoint {
      display: block;
      margin: 24px 0 16px;
      padding: 16px 18px;
      border-radius: 12px;
      background: var(--surface);
      font-size: 13px;
      line-height: 1.8;
      overflow-wrap: anywhere;
    }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; text-underline-offset: 3px; }
    .whitelist a { overflow-wrap: anywhere; }
    .whitelist { font-size: 13px; color: var(--muted); }
    form { margin-top: 32px; }
    label { display: block; margin-bottom: 8px; font-weight: 500; }
    .quick-pick { margin-bottom: 18px; }
    .quick-pick select {
      width: 100%;
      height: 46px;
      padding: 0 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 13px;
    }
    .quick-pick select:disabled { color: var(--muted); }
    .input-row { display: flex; gap: 10px; }
    input, button { font: inherit; }
    input {
      width: 100%;
      min-width: 0;
      height: 46px;
      padding: 0 14px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg);
      color: var(--text);
      font-size: 13px;
    }
    input::placeholder { color: var(--muted); }
    button {
      flex: none;
      padding: 0 22px;
      border: 0;
      border-radius: 10px;
      background: #695cb0;
      color: #ffffff;
      font-weight: 500;
      cursor: pointer;
    }
    button:hover { background: #584b9c; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    #feedback { margin-top: 10px; color: var(--error); font-size: 13px; overflow-wrap: anywhere; }
    footer { padding: 20px 24px 28px; color: var(--muted); font-size: 12px; text-align: center; }
    .filings { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px 18px; margin-top: 6px; }
    .filings a { display: inline-flex; align-items: center; gap: 5px; color: inherit; }
    .filings img { width: 16px; height: 18px; object-fit: contain; }
    @media (max-width: 480px) {
      main { padding: 48px 20px; }
      .input-row { flex-direction: column; }
      button { height: 44px; }
    }
  </style>
</head>
<body>
  <main>
    <a href="https://rinlit.cn/" aria-label="RinLit 官网">
      <img class="logo logo-light" src="https://rinlit.cn/images/hero/share/rinlit-logo.webp" alt="RinLit" width="100" height="38">
      <img class="logo logo-dark" src="https://rinlit.cn/images/hero/share/rinlit-logo-dark.webp" alt="RinLit" width="100" height="38">
    </a>
    <h1>统一下载接口</h1>
    <p class="description">用于我自己项目 Release 包等的下载接口。</p>
    <code class="endpoint">https://download.rinlit.cn/<span style="color: var(--muted)">{文件原始链接}</span></code>
    <p class="whitelist">白名单：仅支持 <a href="https://github.com/RinLit-233-shiroko/Class-Widgets-2">RinLit-233-shiroko/Class-Widgets-2</a>，其他仓库不予处理。</p>
    <form id="download-form">
      <div class="quick-pick">
        <label for="release-picker">快速选择 Release 文件</label>
        <select id="release-picker" disabled>
          <option>正在读取 Release 列表…</option>
        </select>
      </div>
      <label for="download-url">文件原始链接</label>
      <div class="input-row">
        <input id="download-url" type="text" inputmode="url" placeholder="https://github.com/…/releases/download/…" autocomplete="off" spellcheck="false" autocapitalize="off" aria-describedby="feedback">
        <button type="submit">下载</button>
      </div>
      <p id="feedback" role="status" aria-live="polite" hidden></p>
    </form>
  </main>
  <footer>
    <p>© RinLit</p>
    <div class="filings">
      <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">琼ICP备2026014960号-1</a>
      <a href="https://beian.mps.gov.cn/#/query/webSearch?code=46010002002491" target="_blank" rel="noopener noreferrer">
        <img src="https://plaza.cw.rinlit.cn/images/beian-logo.png" alt="" width="16" height="18">
        <span>琼公网安备46010002002491号</span>
      </a>
    </div>
  </footer>
  <script>
    const form = document.getElementById('download-form');
    const input = document.getElementById('download-url');
    const feedback = document.getElementById('feedback');
    const allowedRepo = 'rinlit-233-shiroko/class-widgets-2';

    function downloadTarget(value) {
      const raw = value.trim();
      if (!raw) throw new Error('请输入文件原始链接。');
      const target = new URL(/^https?:\\/\\//i.test(raw) ? raw : 'https://' + raw);
      if (target.protocol !== 'https:' || target.username || target.password || target.port) {
        throw new Error('请使用不含凭据的 HTTPS 文件链接。');
      }
      if (!['github.com', 'raw.githubusercontent.com'].includes(target.hostname)) {
        throw new Error('请使用 GitHub 文件原始链接。');
      }
      const segments = target.pathname.split('/');
      const repo = segments.slice(1, 3).join('/').toLowerCase();
      if (repo !== allowedRepo) throw new Error('该仓库不在白名单内。');
      if (target.hostname === 'github.com') {
        if (!/^(?:releases|archive|blob|raw)$/.test(segments[3]) || !segments[4]) {
          throw new Error('请提供 Release 附件、源码包或具体文件的链接。');
        }
      } else if (!segments[3] || !segments[4]) {
        throw new Error('请提供具体文件的链接。');
      }
      return target.href;
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      try {
        const target = downloadTarget(input.value);
        feedback.hidden = true;
        window.location.href = '/' + target;
      } catch (error) {
        feedback.textContent = error instanceof TypeError ? '链接格式有误，请检查后重试。' : error.message;
        feedback.hidden = false;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      }
    });
    input.addEventListener('input', function () {
      feedback.hidden = true;
      input.removeAttribute('aria-invalid');
    });
  </script>
  <script>
    (function () {
      const picker = document.getElementById('release-picker');
      if (!picker) return;

      const cacheKey = 'rinlit:release-options:v1';
      const maxAge = 30 * 60 * 1000;
      const input = document.getElementById('download-url');
      const feedback = document.getElementById('feedback');

      function readCache() {
        try {
          const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
          if (!cached || !Array.isArray(cached.items) || !cached.items.length) return null;
          return cached;
        } catch (error) {
          return null;
        }
      }

      function writeCache(items) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({ time: Date.now(), items: items }));
        } catch (error) {}
      }

      function apply(items) {
        const selected = picker.value;
        picker.textContent = '';

        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '选择 Release 文件…';
        placeholder.disabled = true;
        placeholder.selected = true;
        picker.appendChild(placeholder);

        const groups = new Map();
        for (const item of items) {
          if (!groups.has(item.tag)) groups.set(item.tag, []);
          groups.get(item.tag).push(item);
        }

        for (const [tag, assets] of groups) {
          const group = document.createElement('optgroup');
          group.label = tag;
          for (const asset of assets) {
            const option = document.createElement('option');
            option.value = asset.url;
            option.textContent = tag + ' · ' + asset.name + (asset.size
              ? ' · ' + (asset.size / 1024 / 1024).toFixed(1) + ' MB'
              : '');
            group.appendChild(option);
          }
          picker.appendChild(group);
        }

        picker.disabled = false;
        if (selected) picker.value = selected;
      }

      picker.addEventListener('change', function () {
        if (!picker.value) return;
        input.value = picker.value;
        input.scrollLeft = 0;
        feedback.hidden = true;
        input.removeAttribute('aria-invalid');
      });

      const cached = readCache();
      if (cached && Date.now() - cached.time < maxAge) apply(cached.items);

      fetch('https://api.github.com/repos/RinLit-233-shiroko/Class-Widgets-2/releases?per_page=6', {
        headers: { Accept: 'application/vnd.github+json' }
      })
        .then(function (response) {
          if (!response.ok) throw new Error('release request failed');
          return response.json();
        })
        .then(function (releases) {
          const items = [];
          for (const release of releases) {
            if (release.draft) continue;
            for (const asset of release.assets || []) {
              if (asset.browser_download_url) {
                items.push({
                  tag: release.tag_name,
                  name: asset.name,
                  size: asset.size,
                  url: asset.browser_download_url
                });
              }
            }
          }
          if (!items.length) throw new Error('no release assets');
          apply(items);
          writeCache(items);
        })
        .catch(function () {
          if (!cached) {
            picker.textContent = '';
            const option = document.createElement('option');
            option.textContent = '暂时无法读取 Release 列表，请手动粘贴链接';
            picker.appendChild(option);
            picker.disabled = true;
          }
        });
    })();
  </script>
</body>
</html>
`
/* ==== END GENERATED ==== */

/* ============================ 平台入口 ============================ */

/**
 * 统一派发：兼容三种调用形态
 *   - Cloudflare 传统：dispatch(event.request)
 *   - EdgeOne：       dispatch(context)      context.request 是 Request
 *   - ESA：           dispatch(request)
 * @param {any} input
 */
function dispatch(input) {
  const req = (input && typeof input === 'object' && input.request instanceof Request)
    ? input.request
    : input
  return handle(req)
}

export { handle, dispatch }

/** ESM 默认导出：Cloudflare 现代形态 / ESA / EdgeOne 都能接 */
export default {
  /** @param {Request} request */
  async fetch(request) {
    return dispatch(request)
  },
}

/**
 * Cloudflare 传统 Service Worker 形态。
 * ESA 没有 addEventListener，这里做能力探测；EdgeOne 同理。
 */
if (typeof addEventListener === 'function') {
  try {
    addEventListener('fetch', event => {
      event.respondWith(dispatch(event.request))
    })
  } catch {
    // 运行时不支持该形态，忽略即可
  }
}
