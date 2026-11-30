import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { Locale } from '../../shared/protocol.ts'

type SpeechNode = { type: string; value?: string; children?: SpeechNode[] }
const omitted = new Set(['html', 'image', 'imageReference', 'definition', 'code', 'footnoteDefinition'])
const pauses = new Set(['root', 'list', 'listItem', 'blockquote', 'table', 'tableRow'])

function phrase(node: SpeechNode): string {
  if (omitted.has(node.type)) return ''
  if (node.type === 'break') return ' '
  if (node.value !== undefined) return node.value
  const pieces = (node.children ?? []).map(phrase)
  return pauses.has(node.type) ? pieces.filter(Boolean).join('. ') : pieces.join('')
}

export function spokenText(markdown: string, locale: Locale) {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  return phrase(tree)
    .replace(/\bUSD\b/g, locale === 'kk' ? 'АҚШ доллары' : 'долларов США')
    .replace(/\bKZT\b/g, locale === 'kk' ? 'теңге' : 'тенге')
    .replace(/\bRUB\b/g, locale === 'kk' ? 'Ресей рублі' : 'рублей')
    // oxlint-disable-next-line no-control-regex -- Strip control characters disallowed in SSML.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s+/gu, ' ').trim()
}

export function escapeXml(text: string) {
  return text.replace(/[&<>"']/g, (character) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character] ?? '')
}
