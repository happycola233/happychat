import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { pipeline, type Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

/**
 * 访问外部网站（引用来源的名称与图标）的受限 HTTP 客户端。
 *
 * 目标主机名来自模型输出，必须当作不可信输入：只允许默认端口的 http(s)，
 * 在建立连接时校验 DNS 解析出的每个地址，拒绝本机、内网、链路本地等地址；
 * 重定向逐跳重新校验，响应体限长、整体限时。全局 fetch 无法接管 DNS 结果，故直接用 node:http(s)。
 */

const BLOCKED_ADDRESSES = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_ADDRESSES.addSubnet(network, prefix, 'ipv4')
}
// 198.18.0.0/15（基准测试保留段）不拦：Clash 等代理的 fake-ip 模式把所有域名解析到这一段，
// 再由代理连接真实目标，拦掉它会让开发机上的全部抓取失败；它也不是内网服务使用的地址段。
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  // NAT64 地址可能指回内网 IPv4，整段拒绝。IPv4 映射地址（::ffff:a.b.c.d）由 BlockList
  // 自动按上面的 IPv4 规则判定，不能再加 ::ffff:0:0/96：那会让所有 IPv4 地址都命中。
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED_ADDRESSES.addSubnet(network, prefix, 'ipv6')
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !BLOCKED_ADDRESSES.check(address, 'ipv4')
  if (family === 6) return !BLOCKED_ADDRESSES.check(address, 'ipv6')
  return false
}

export class PublicFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PublicFetchError'
  }
}

/** 解析结果中只要有一个非公网地址就整体拒绝，避免连接阶段挑中内网地址。 */
const publicOnlyLookup = ((hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true as const }, (error, addresses: LookupAddress[]) => {
    if (error) {
      callback(error, '', 0)
      return
    }
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
      callback(new PublicFetchError(`拒绝访问非公网地址：${hostname}`), '', 0)
      return
    }
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}) as LookupFunction

function assertFetchableUrl(url: URL) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PublicFetchError(`不支持的协议：${url.protocol}`)
  }
  if (url.username || url.password) throw new PublicFetchError('网址不能包含账号信息')
  if (url.port) throw new PublicFetchError('只允许默认端口')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(hostname) && !isPublicAddress(hostname)) {
    throw new PublicFetchError(`拒绝访问非公网地址：${hostname}`)
  }
}

export interface PublicResource {
  /** 跟随重定向后的最终地址。 */
  url: URL
  contentType: string
  body: Buffer
}

export interface PublicFetchOptions {
  accept: string
  maxBytes: number
  /** 超出 maxBytes 时截断返回（网页只需 <head>），否则视为失败（图片不完整无用）。 */
  truncate?: boolean
  timeoutMs?: number
}

const MAX_REDIRECTS = 4
const DEFAULT_TIMEOUT_MS = 6000
// 部分站点拒绝没有浏览器标识的请求；只取公开首页与图标，不携带任何用户信息。
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 解压响应体；pipeline 让中断、超时与解压错误在两端之间传递，读取方不会一直等待。 */
function decodedStream(response: IncomingMessage): Readable {
  const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase()
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : null
  return decoder ? pipeline(response, decoder, () => {}) : response
}

async function readBody(response: IncomingMessage, options: PublicFetchOptions): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of decodedStream(response)) {
      const buffer = chunk as Buffer
      if (size + buffer.length > options.maxBytes) {
        if (!options.truncate) throw new PublicFetchError('响应超出大小上限')
        chunks.push(buffer.subarray(0, options.maxBytes - size))
        size = options.maxBytes
        break
      }
      chunks.push(buffer)
      size += buffer.length
    }
  } finally {
    // 提前结束读取时关闭连接，不再下载剩余内容。
    if (!response.complete) response.destroy()
  }
  return Buffer.concat(chunks, size)
}

function sendRequest(url: URL, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      {
        method: 'GET',
        lookup: publicOnlyLookup,
        signal,
        headers: {
          Accept: accept,
          'Accept-Encoding': 'gzip, deflate, br',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': USER_AGENT,
        },
      },
      resolve,
    )
    outgoing.on('error', reject)
    outgoing.end()
  })
}

/** GET 一个公网资源，跟随重定向；非 2xx 视为失败。 */
export async function fetchPublicResource(
  input: URL,
  options: PublicFetchOptions,
): Promise<PublicResource> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  let url = input
  for (let redirects = 0; ; redirects += 1) {
    assertFetchableUrl(url)
    const response = await sendRequest(url, options.accept, signal)
    const status = response.statusCode ?? 0
    const location = response.headers.location
    if (status >= 300 && status < 400 && location) {
      response.resume()
      if (redirects >= MAX_REDIRECTS) throw new PublicFetchError('重定向次数过多')
      url = new URL(location, url)
      continue
    }
    if (status < 200 || status >= 300) {
      response.resume()
      throw new PublicFetchError(`HTTP ${status}`)
    }
    return {
      url,
      contentType: String(response.headers['content-type'] ?? ''),
      body: await readBody(response, options),
    }
  }
}
