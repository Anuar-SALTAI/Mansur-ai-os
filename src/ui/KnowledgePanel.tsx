import { useEffect, useState } from 'react'
import { researchLink } from '../../shared/internet'
import { docxMime,documentByteLimit, type DocumentInfo, type DocumentView } from '../../shared/knowledge'
import type { Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'

import { knowledgeCopy } from '../knowledge-copy'
import { learningCopy } from '../learning-copy'
import { LearningPanel } from './LearningPanel'

type Client = ReturnType<typeof conversationApi>

export function KnowledgePanel({locale,client,academy,selected,onSelect,halted}: {
  locale: Locale; client: Client['agents']; academy?: Client['academy']; selected?: string; onSelect:(id?: string)=>void; halted:boolean
}) {
  const t = knowledgeCopy[locale]
  const [library,setLibrary] = useState<DocumentInfo[]>([])
  const [view,setView] = useState<DocumentView>()
  const [file,setFile] = useState<File>()
  const [search,setSearch] = useState('')
  const [submitted,setSubmitted] = useState('')
  const [problem,setProblem] = useState('')
  const [busy,setBusy] = useState(false)
  const [learning,setLearning] = useState<string>()

  useEffect(()=>{
    let active = true
    void client.documents().then((items)=>{if(active)setLibrary(items)},()=>{if(active)setProblem(errors[locale].connection_lost)})
    return ()=>{active=false}
  },[client,locale])
  useEffect(()=>{
    let active = true
    if (selected) void client.document(selected).then((result)=>{if(active)setView(result)},()=>{if(active)setProblem(errors[locale].not_found)})
    return ()=>{active=false}
  },[client,selected,locale])

  const current = view?.document.id===selected ? view : undefined
  async function doWork(action:()=>Promise<void>) {
    setProblem('')
    setBusy(true)
    try { await action() }
    catch (error) {
      setProblem(error instanceof ApiError ? error.documentProblem ? t[error.documentProblem] : errors[locale][error.code] : errors[locale].connection_lost)
    } finally { setBusy(false) }
  }

  const source = current?.document
  const link = source?.url && researchLink(source.url)
  return <section aria-label={t.library}>
    <h3>{t.library}</h3>
    {problem && <p role="alert" className="mansur-error">{problem}</p>}
    <form onSubmit={(event)=>{
      event.preventDefault()
      if (!file || busy || halted) return
      const form = event.currentTarget
      void doWork(async()=>{
        if (file.size>documentByteLimit) throw new ApiError('body_limit',undefined,undefined,undefined,'size')
        const formats: Record<string,string> = { txt:'text/plain',html:'text/html',htm:'text/html',pdf:'application/pdf',docx:docxMime }
        const mime = formats[file.name.split('.').at(-1)?.toLowerCase() ?? '']
        if (!mime) throw new ApiError('invalid_request',undefined,undefined,undefined,'format')
        const result = await client.importDocument(file,mime)
        setLibrary(await client.documents())
        onSelect(result.id)
        setFile(undefined)
        form.reset()
      })
    }}>
      <label>{t.file}<input type="file" accept=".html,.htm,.txt,.pdf,.docx" aria-description="HTML, TXT, PDF, DOCX" onChange={(event)=>setFile(event.target.files?.[0])} /></label>
      <button className="bl-btn" type="submit" disabled={busy || !file || halted}>{t.import}</button>
    </form>
    {library.length>0 && <label>{t.openList}<select value={selected ?? ''} disabled={busy}
      onChange={(event)=>{setSearch('');setSubmitted('');onSelect(event.target.value || undefined)}}>
      <option value="">{t.openList}</option>
      {library.map((item)=><option key={item.id} value={item.id}>{item.title}</option>)}
    </select></label>}
    {current && source && <article key={source.id}>
      <h4>{link ? <a href={link.href} target="_blank" rel="noopener noreferrer">{source.title}</a> : source.title}</h4>
      {source.reader && <p>{t[source.reader==='browser' ? 'browserReader' : source.reader==='file' ? 'fileReader' : source.reader]}</p>}
      {source.fallback && <p>{source.fallback.identifier} · {t[source.fallback.edition]}</p>}
      <p>{t[source.origin==='import' ? 'local' : source.origin]} · {t[source.coverage]} · {t.pieces} {source.sections}</p>
      <details>
        <summary>{t.dates}</summary>
        <p>{t.published} {source.published ?? t.none} · {t.revised} {source.revised ?? t.none} · {t.effective} {source.effective ?? t.none}</p>
        {source.fallback?.reference && <p>{t.expectedRevision} {source.fallback.reference.revised ?? t.none} · {t.expectedEffective} {source.fallback.reference.effective ?? t.none}
          {source.fallback.reference.source && <> · <a href={source.fallback.reference.source} target="_blank" rel="noopener noreferrer">{t.metadata_only}</a></>}</p>}
        {source.revisionCheck && <p>{t[source.revisionCheck.state]} · {new Date(source.revisionCheck.comparedAt).toLocaleDateString(locale)}</p>}
        <p>{t.check}</p>
        <code>SHA-256 {source.fingerprint}</code>
      </details>
      <form onSubmit={(event)=>{event.preventDefault();void doWork(async()=>{setView(await client.document(source.id,search));setSubmitted(search)})}}>
        <label>{t.search}<input maxLength={240} value={search} onChange={(event)=>setSearch(event.target.value)} /></label>
        <button className="bl-btn" disabled={busy} type="submit">{t.find}</button>
      </form>
      {current.passages.length===0 && <p>{t.noMatches}</p>}
      {current.passages.map((part)=><details key={part.number}>
        <summary>#{part.number} {part.page && <>· {t.page} {part.page} </>}{part.heading && <>· {part.heading}</>}</summary>
        <p style={{whiteSpace:'pre-wrap'}}>{part.text}</p>
        {part.links.map((item)=>{
          const url = researchLink(item.url)
          if (!url) return null
          const original = new URL(item.url)
          url.hash = original.hash
          return <p key={item.url}><a href={url.href} target="_blank" rel="noopener noreferrer">{item.title}</a></p>
        })}
      </details>)}
      {current.next !== undefined && <button className="bl-btn" type="button" disabled={busy}
        onClick={()=>void doWork(async()=>setView(await client.document(source.id,submitted,current.next)))}>{t.next}</button>}
      <details onToggle={(event)=>{if(event.currentTarget.open)setLearning(source.id)}}>
        <summary>{learningCopy[locale].title}</summary>
        {learning===source.id && <LearningPanel key={source.id} source={source} locale={locale} client={client} academy={academy} halted={halted}/>}
      </details>
      <details>
        <summary>{t.draft}</summary>
        {current.draft.study && <details>
          <summary>{t.study}</summary>
          <p>{t.scanned} {current.draft.study.scanned} · {t.topics} {current.draft.study.topics} · {t.represented} {current.draft.study.represented}</p>
          <p>{t[current.draft.study.review]}</p>
          <ol>{current.draft.study.references.map(({number,url,quote,heading,page})=><li key={number}>
            {url ? <a href={url} target="_blank" rel="noopener noreferrer">#{number} {heading}</a> : <>#{number} {heading}</>}
            {page && <> · {t.page} {page}</>}<blockquote>{quote}</blockquote>
          </li>)}</ol>
        </details>}
        <p style={{whiteSpace:'pre-wrap'}}>{current.draft.text}</p>
        {current.draft.material ? <p role="status">{t.sent}</p> : academy && <form onSubmit={(event)=>{
          event.preventDefault()
          const fields = Object.fromEntries(new FormData(event.currentTarget))
          void doWork(async()=>{
            await academy.manage({action:'document_material',confirmed:true,document:source.id,...fields})
            setView(await client.document(source.id,submitted))
          })
        }}>
          <label>{t.edition}<input name="edition" required maxLength={120} defaultValue={source.revised ?? ''} /></label>
          <label>{t.published}<input name="published" type="date" required defaultValue={source.published ?? ''} /></label>
          <label>{t.validity}<input name="validUntil" type="date" required /></label>
          <label>{t.specialization}<input name="specialization" required maxLength={220} /></label>
          <button className="bl-btn" type="submit" disabled={busy || halted}>{t.stage}</button>
        </form>}
      </details>
      <button className="bl-btn" type="button" disabled={busy} onClick={()=>void doWork(async()=>{
        await client.removeDocument(source.id)
        onSelect(undefined)
        setLibrary(await client.documents())
      })}>{t.remove}</button>
    </article>}
  </section>
}
