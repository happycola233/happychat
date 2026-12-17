/**
 * 拼接上游 Base URL 与路径。Base 末尾通常已是 `/v1`（例如 https://host/llm/v1），
 * 因此必须用「去尾斜杠 + 去头斜杠 + 拼接」而非 new URL(path, base)（后者会丢掉 /v1）。
 */
export function joinBaseUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '')
  const p = path.replace(/^\/+/, '')
  return `${b}/${p}`
}

/**
 * Anthropic 的 Base URL 同时兼容官方根地址（`https://api.anthropic.com`）与已经包含
 * `/v1` 的网关地址，避免生成重复的 `/v1/v1`。
 */
export function joinAnthropicUrl(base: string, versionedPath: `/v1/${string}`): string {
  const normalizedBase = base.replace(/\/+$/, '')
  const path = /\/v1$/i.test(normalizedBase) ? versionedPath.slice(3) : versionedPath
  return joinBaseUrl(normalizedBase, path)
}

/**
 * Gemini 的 Base URL 可以是官方根地址（`https://generativelanguage.googleapis.com`）、
 * 网关前缀（如 `https://host/gemini`），也可以已含版本段（`/v1beta`、`/v1`）；
 * 未带版本段时补 Gemini API 当前的 `/v1beta`。
 */
export function joinGeminiUrl(base: string, path: `/${string}`): string {
  const normalizedBase = base.replace(/\/+$/, '')
  return /\/v\d+(?:alpha|beta)?\d*$/i.test(normalizedBase)
    ? joinBaseUrl(normalizedBase, path)
    : joinBaseUrl(normalizedBase, `/v1beta${path}`)
}

/** generateContent 的型号与流式选项属于 URL，保留网关的模型命名空间。 */
export function geminiGenerateContentPath(modelId: string, stream: boolean): `/${string}` {
  const id = modelId
    .replace(/^models\//, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/')
  return `/models/${id}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
}

/** Google 搜索建议允许直达搜索页，也允许 Google 返回的带签名跳转链接。 */
export function isGoogleSearchLink(value: string): boolean {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== 'https:') return false
  return (
    ((url.hostname === 'www.google.com' || url.hostname === 'google.com') &&
      url.pathname === '/search') ||
    (url.hostname === 'vertexaisearch.cloud.google.com' &&
      url.pathname.startsWith('/grounding-api-redirect/'))
  )
}

/** 将不可信上游 URL 收敛为可安全点击的绝对网页地址。 */
export function safeHttpUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}
