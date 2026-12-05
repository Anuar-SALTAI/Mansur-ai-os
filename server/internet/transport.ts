import { lookup } from 'node:dns/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { researchLink } from '../../shared/internet.ts'
import { CoreError } from '../errors.ts'

const agentName = 'MansurAIOS/0.5 (+https://github.com/Anuar-SALTAI/Mansur-ai-os)'
const addressPolicies = ['192.0.0.0/24', '192.88.99.0/24', '198.18.0.0/15', '192.0.2.0/24', '198.51.100.0/24',
  '203.0.113.0/24', '240.0.0.0/4', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']
  .map((rule) => ipaddr.parseCIDR(rule))
const globalV6 = ipaddr.IPv6.parseCIDR('2000::/3')
const sensitiveParameter = /(?:token|secret|password|passwd|session|auth|(?:api[-_]?)?key|signature|credential|email|access|state|ticket|sig|code)/iu

export function isPublicAddress(value: string) {
  if (value.includes('%') || !isIP(value)) return false
  const address = ipaddr.parse(value)
  if (address.range() !== 'unicast') return false
  if (address instanceof ipaddr.IPv6 && !address.match(globalV6)) return false
  return !addressPolicies.some(([subnet, bits]) =>
    address instanceof ipaddr.IPv4 && subnet instanceof ipaddr.IPv4 ? address.match(subnet, bits) :
      address instanceof ipaddr.IPv6 && subnet instanceof ipaddr.IPv6 && address.match(subnet, bits))
}

function hostname(url: URL) { return url.hostname.replace(/^\[|\]$/gu, '') }
export function publicTarget(value: string) {
  const url = researchLink(value)
  if (!url) throw new CoreError('internet_target')
  const host = hostname(url)
  if (host.length > 253 || host.endsWith('.') || (!isIP(host) &&
    (!/^[a-z\d.-]+$/iu.test(host) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|onion|arpa|invalid|test)$/iu.test(host)))) {
    throw new CoreError('internet_target')
  }
  if (isIP(host) && !isPublicAddress(host)) throw new CoreError('internet_target')
  if ([...url.searchParams.keys()].some((key) => sensitiveParameter.test(key))) throw new CoreError('internet_target')
  return url
}

type Address = { address: string; family: number }
type RawResponse = { status: number; headers: Readonly<Record<string, string | string[] | undefined>>; body: AsyncIterable<Uint8Array>; close(): void }
type Wire = (url: URL, address: Address, headers: Record<string, string>, signal: AbortSignal) => Promise<RawResponse>
type Resolve = (host: string) => Promise<Address[]>

const wire: Wire = (url, chosen, headers, signal) => new Promise((resolve, reject) => {
  const send = url.protocol === 'https:' ? https : http
  const request = send(url, {
    method: 'GET', agent: false, signal, headers,
    family: chosen.family, lookup: (_host, _options, callback) => callback(null, chosen.address, chosen.family),
    rejectUnauthorized: true, maxHeaderSize: 16_384,
  }, (response) => resolve({
    status: response.statusCode ?? 0, headers: response.headers, body: response,
    close: () => response.destroy(),
  }))
  request.once('error', reject)
  request.end()
})

function aborted<T>(operation: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

type GetOptions = { signal: AbortSignal; format: 'page' | 'json'; secret?: { token: string; origin: string }; beforeDispatch?: () => void; exact?: boolean }
export class PublicWebTransport {
  readonly #resolve: Resolve
  readonly #send: Wire

  constructor(resolve: Resolve = (name) => lookup(name, { all: true, order: 'verbatim' }), send: Wire = wire) {
    this.#resolve = resolve
    this.#send = send
  }

  async get(value: string, options: GetOptions) {
    let url = publicTarget(value)
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(8_000)])
    const maximum = options.format === 'page' ? 768 * 1024 : 320 * 1024
    for (let redirects = 0; redirects <= 3; redirects++) {
      signal.throwIfAborted()
      const host = hostname(url)
      const family = isIP(host)
      if (options.secret && (url.origin !== options.secret.origin || url.protocol !== 'https:')) throw new CoreError('internet_target')
      const resolved = family ? [{ address: host, family }] : await aborted(this.#resolve(host), signal)
      if (!resolved.length || resolved.some(({ address, family }) => isIP(address) !== family || !isPublicAddress(address))) {
        throw new CoreError('internet_target')
      }
      const chosen = resolved.find(({ family }) => family === 4) ?? resolved[0]
      const headers = {
        'User-Agent': agentName, 'Accept-Encoding': 'identity',
        Accept: options.format === 'json' ? 'application/json' : 'text/html, application/xhtml+xml, text/plain;q=0.9',
        ...(options.secret ? { 'X-Subscription-Token': options.secret.token } : {}),
      }
      signal.throwIfAborted()
      options.beforeDispatch?.()
      const response = await this.#send(url, chosen, headers, signal)
      try {
        const { status } = response
        const header = (key: string) => {
          const value = response.headers[key]
          return typeof value === 'string' ? value : undefined
        }
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = header('location')
          if (options.exact || options.format === 'json' || redirects === 3 || !location || /[\p{Cc}\s\\]/u.test(location)) {
            throw new CoreError('internet_target')
          }
          const next = publicTarget(new URL(location, url).href)
          if (url.protocol === 'https:' && next.protocol !== 'https:') throw new CoreError('internet_target')
          url = next
          continue
        }
        if (status !== 200) throw new CoreError('internet_unavailable')
        const type = header('content-type') ?? ''
        const mime = type.split(';')[0].trim().toLowerCase()
        if (!(options.format === 'json' ? mime === 'application/json' :
          ['text/plain', 'text/html', 'application/xhtml+xml'].includes(mime))) throw new CoreError('internet_target')
        if (Number(header('content-length')) > maximum || !/^(?:identity)?$/iu.test(header('content-encoding') ?? '')) {
          throw new CoreError('internet_target')
        }
        const charset = /charset\s*=\s*["']?([\w-]+)/iu.exec(type)?.[1] ?? 'utf-8'
        const chunks: Uint8Array[] = []
        let size = 0
        for await (const chunk of response.body) {
          signal.throwIfAborted()
          size += chunk.byteLength
          if (size > maximum) throw new CoreError('internet_target')
          chunks.push(chunk)
        }
        const supported = /^(?:utf-8|utf8|windows-1251|windows-1252|iso-8859-1|us-ascii)$/iu.test(charset)
        if (!supported) throw new CoreError('internet_target')
        return { url: url.href, text: new TextDecoder(charset).decode(Buffer.concat(chunks, size)), mime }
      } finally {
        response.close()
      }
    }
    throw new CoreError('internet_target')
  }
}
