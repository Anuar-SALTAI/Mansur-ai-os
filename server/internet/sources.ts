import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import type { ResearchSource } from '../../shared/internet.ts'
import { isPublicRegion, researchFacets, researchTokens, type PublicSearchPlan } from '../../shared/research-plan.ts'
import { publicTarget } from './transport.ts'
import type { IndexedDocument } from '../knowledge/extract.ts'

export type Evidence = { source: ResearchSource; text: string; links?: readonly Evidence[]; document?: IndexedDocument }
export const excluded = new Set(['script', 'style', 'noscript', 'template', 'head', 'nav', 'header', 'footer', 'aside', 'form',
  'input', 'button', 'select', 'iframe', 'svg', 'canvas', 'object'])
const breaks = new Set(['p', 'div', 'section', 'tr', 'br', 'li', 'th', 'td', 'article', 'main', 'h1', 'h2', 'h3', 'h4'])
const primaryHosts = ['gov.kz', 'goszakup.gov.kz', 'egov.kz', 'adilet.zan.kz', 'akorda.kz', 'stat.gov.kz', 'nationalbank.kz', 'parlam.kz',
  'zan.gov.kz', 'un.org', 'who.int', 'oecd.org', 'worldbank.org']

export function isOfficial(url: string) {
  const { hostname: name, protocol } = new URL(url)
  return protocol === 'https:' && (primaryHosts.some((root) => name === root || name.endsWith('.' + root)) || /\.gov$/u.test(name))
}

function clean(text: string, limit: number) {
  return text.replace(/[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().slice(0, limit)
}

export function element(node: Tree.Node): node is Tree.Element { return 'tagName' in node }

export function findNodes(root: Tree.Node, match: (node: Tree.Element) => boolean) {
  const found: Tree.Element[] = []
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    if (element(node) && match(node)) found.push(node)
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index])
  }
  return found
}

export function plain(root: Tree.Node, limit: number) {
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

function relatedPublications(document: Tree.Node, value: string) {
  if (!isOfficial(value)) return []
  const origin = new URL(value)
  const links = new Map<string, Evidence>()
  for (const node of findNodes(document, ({ tagName }) => tagName === 'a')) {
    const href = node.attrs.find(({ name }) => name === 'href')?.value
    if (!href) continue
    try {
      const link = publicTarget(new URL(href, origin).href)
      if (link.origin !== origin.origin || link.search || link.pathname === origin.pathname) continue
      const path = decodeURI(link.pathname)
      if (!/\/(?:publications|news|docs|details)\/(?:[\p{L}\d_-]{2,}\/)*[\p{L}\d_-]{2,}\/?$/u.test(path) ||
        /(?:download|redirect|proxy|login|logout|callback)/iu.test(path)) continue
      const label = plain(node, 180)
      if (label.length < 12) continue
      const related = hit(link.href, label)
      if (related) links.set(link.href, related)
      if (links.size >= 32) break
    } catch { /* Ignore malformed or out-of-scope links. */ }
  }
  return [...links.values()]
}

function excerpt(document: Tree.Node, plan?: PublicSearchPlan) {
  const broad = plain(document, plan ? 20_000 : 3400)
  if (!plan || broad.length <= 3400) return broad
  const blocks = findNodes(document, ({ tagName }) => tagName === 'table' || tagName === 'h2' || tagName === 'h3' || tagName === 'p').slice(0, 200)
  const texts = blocks.map((block) => plain(block, 1800))
  const ranked = texts.map((text, index) => {
    const words = researchTokens(text)
    const facets = researchFacets(words)
    const topics = plan.facets.filter((facet) => !isPublicRegion(facet) && facets.includes(facet)).length
    const dates = plan.years.filter((year) => words.includes(year)).length
    return { index, score: topics * 3 + dates * 2 + (topics && blocks[index].tagName === 'table' ? 4 : 0) }
  }).sort((a, b) => b.score - a.score)
  if (!ranked[0]?.score) return broad.slice(0, 3400)
  const keep = new Set<number>()
  for (const { index, score } of ranked.slice(0, 4)) {
    if (!score) continue
    for (const offset of [-1, 0, 1]) if (texts[index + offset]) keep.add(index + offset)
  }
  return [...keep].sort((a, b) => a - b).map((index) => texts[index]).join('\n').slice(0, 3400)
}

export function extractPage(url: string, html: string, mime: string, hint?: Evidence, plan?: PublicSearchPlan): Evidence | undefined {
  if (mime === 'text/plain') {
    const source = hit(url, hint?.source.title ?? new URL(url).hostname)
    const text = clean(html, 3400)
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
  const content = preferred.slice(0, 12).find((node) => plain(node, 120).length >= 60) ?? body
  const text = content ? excerpt(content, plan) : ''
  const links = plan ? relatedPublications(content ?? tree, url) : []
  return text ? { source: { ...source.source, read: true, publishedAt }, text, ...(links.length && { links }) } : undefined
}
