import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import type { ResearchSource } from '../../shared/internet.ts'
import { publicTarget } from './transport.ts'

export type Evidence = { source: ResearchSource; text: string }
const excluded = new Set(['script', 'style', 'noscript', 'template', 'head', 'nav', 'header', 'footer', 'aside', 'form',
  'input', 'button', 'select', 'iframe', 'svg', 'canvas', 'object'])
const breaks = new Set(['p', 'div', 'section', 'tr', 'br', 'li', 'th', 'td', 'article', 'main', 'h1', 'h2', 'h3', 'h4'])
const primaryHosts = ['gov.kz', 'egov.kz', 'adilet.zan.kz', 'akorda.kz', 'stat.gov.kz', 'nationalbank.kz', 'parlam.kz',
  'zan.gov.kz', 'un.org', 'who.int', 'oecd.org', 'worldbank.org']

export function isOfficial(url: string) {
  const { hostname: name, protocol } = new URL(url)
  return protocol === 'https:' && (primaryHosts.some((root) => name === root || name.endsWith('.' + root)) || /\.gov$/u.test(name))
}

function clean(text: string, limit: number) {
  return text.replace(/[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().slice(0, limit)
}

function element(node: Tree.Node): node is Tree.Element { return 'tagName' in node }

function findNodes(root: Tree.Node, match: (node: Tree.Element) => boolean) {
  const found: Tree.Element[] = []
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    if (element(node) && match(node)) found.push(node)
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index])
  }
  return found
}

function plain(root: Tree.Node, limit: number) {
  let result = ''
  const pending = [root]
  while (pending.length && result.length < limit * 2) {
    const node = pending.pop()!
    if (!element(node) && 'value' in node) {
      result += node.value.slice(0, limit * 2 - result.length)
      continue
    }
    if (element(node) && (excluded.has(node.tagName) || node.attrs.some(({ name, value }) =>
      name === 'hidden' || (name === 'aria-hidden' && value === 'true')))) continue
    if (element(node) && breaks.has(node.tagName)) result += ' '
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index])
  }
  return clean(result, limit)
}

function date(value: string | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:T[0-9:.+Z-]+)?$/u.test(value)) return
  const seconds = Date.parse(value)
  if (Number.isFinite(seconds) && seconds <= Date.now() + 86_400_000) return new Date(seconds).toISOString().slice(0, 10)
}

export function hit(url: string, title: string, excerpt = '', published?: string): Evidence | undefined {
  try {
    const link = publicTarget(url)
    // Search snippets can contain HTML tags and entities.
    const readable = plain(parseFragment(title.slice(0, 1000)), 180)
    return { source: { url: link.href, title: readable || link.hostname, retrievedAt: Date.now(),
      publishedAt: date(published), official: isOfficial(link.href), read: false },
      text: plain(parseFragment(excerpt.slice(0, 3000)), 550) }
  } catch { return undefined }
}

export function extractPage(url: string, html: string, mime: string, hint?: Evidence): Evidence | undefined {
  if (mime === 'text/plain') {
    const source = hit(url, hint?.source.title ?? new URL(url).hostname)
    const text = clean(html, 2300)
    return source && text ? { source: { ...source.source, read: true }, text } : undefined
  }
  const tree = parse(html, { scriptingEnabled: false })
  const title = findNodes(tree, (node) => node.tagName === 'title')[0]
  const source = hit(url, title ? plain(title, 180) : hint?.source.title ?? new URL(url).hostname)
  if (!source) return
  const metadata = findNodes(tree, (node) => node.tagName === 'meta').map(({ attrs }) => Object.fromEntries(attrs.map(({ name, value }) => [name, value])))
  const publishedAt = date(metadata.find((item) => ['article:published_time', 'datePublished', 'citation_publication_date', 'dcterms.issued']
    .includes(item.property ?? item.name ?? item.itemprop))?.content) ?? hint?.source.publishedAt
  const preferred = findNodes(tree, (node) => ['article', 'main'].includes(node.tagName) || node.attrs.some(({ name, value }) => name === 'role' && value === 'main'))
  const body = findNodes(tree, (node) => node.tagName === 'body')[0]
  const text = preferred.slice(0, 12).map((node) => plain(node, 2300)).find((value) => value.length >= 60) ?? (body ? plain(body, 2300) : '')
  return text ? { source: { ...source.source, read: true, publishedAt }, text } : undefined
}
