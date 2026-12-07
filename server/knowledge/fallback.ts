import type { DocumentInfo,SourceFallback } from '../../shared/knowledge.ts'
import type { IndexedDocument } from './extract.ts'

function words(value: string) {
  return value.replaceAll('№',' ').normalize('NFKC').toUpperCase().replace(/[ІӀ]/gu,'I').replace(/[^\p{L}\p{N}]+/gu,' ').trim()
}

export function matchesIdentity(document: IndexedDocument, identifier: string) {
  const expected=' '+words(identifier)+' '
  return (document.identityClues ?? [document.info.title]).some((clue)=>(' '+words(clue)+' ').includes(expected))
}

export function compareEdition(info: DocumentInfo | IndexedDocument['info'], expected: SourceFallback) {
  const pairs=[[info.revised,expected.revised],[info.effective,expected.effective]]
  if(pairs.some(([observed,reference])=>Boolean(observed && reference && observed!==reference)))return 'different'
  if(pairs.every(([observed,reference])=>Boolean(observed && reference)))return 'declared_match'
  return 'unconfirmed'
}
