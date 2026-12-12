import { useEffect,useState } from 'react'
import type { AcademyProgram } from '../../shared/academy'
import { researchLink } from '../../shared/internet'
import type { DocumentInfo } from '../../shared/knowledge'
import type { LearningCitation,LearningDiagnostic,LearningEstimate,LearningEvidenceRef,LearningLocalCheck,LearningModel,LearningModule,LearningRun } from '../../shared/learning'
import type { Locale } from '../../shared/protocol'
import { ApiError,type conversationApi } from '../api'
import { academyStatus } from '../academy-status'
import { errors } from '../i18n'
import { learningCopy } from '../learning-copy'

type Client=ReturnType<typeof conversationApi>

function SourceQuote({quote,item,locale}:{quote:string;item:LearningCitation;locale:Locale}){
  const url=item.url && researchLink(item.url)
  const href=url && item.url && url.href+new URL(item.url).hash
  const label=(item.heading ?? learningCopy[locale].passage)+' · #'+item.passage+(item.clause ? ' · '+item.clause : '')
  return <li>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{label}</a> : label}
    <blockquote>{item.segments ? item.segments.map((segment,index)=><p key={index}>
      <small>#{segment.passage}{segment.page ? ' · '+segment.page : ''}</small> {segment.quote}
    </p>) : quote}</blockquote>
  </li>
}

export function LessonContent({module,locale}:{module:LearningModule;locale:Locale}) {
  const t=learningCopy[locale]
  const analysis=module.professional
  const synthesis=analysis?.synthesis
  return <>
    {(['theory','requirements','restrictions','exceptions'] as const).map((group)=>module[group].length>0 &&
      <section key={group} aria-label={t[group]}>
        <h5>{t[group]}</h5>
        <ul>{module[group].map((item,i)=><SourceQuote key={i} item={item} quote={item.quote} locale={locale}/>)}</ul>
      </section>)}
    {module.evidence?.some(({complete})=>!complete) && <details><summary>{t.incomplete}</summary>
      <ul>{module.evidence.filter(({complete})=>!complete).map(({id,quote})=><SourceQuote key={id} item={quote} quote={quote.quote} locale={locale}/>)}</ul>
    </details>}
    {analysis && <>
      <h5>{t.interpretation}</h5>
      <ol>{analysis.explanations.map((item)=><li key={item.evidence}>
        <p>{t.passage} {module.evidence?.find(({id})=>id===item.evidence)?.quote.segments?.map(({passage})=>'#'+passage).filter((x,i,items)=>items.indexOf(x)===i).join(', ')} · {item.interpretation}</p>
        {item.items.length>0 && <ol>{item.items.map((point,index)=><li key={index}>{point}
          {analysis.review.find(({id})=>id===item.evidence)?.items[index]===false && <small> · {t.rejected}</small>}
        </li>)}</ol>}
        <dl>{(['conditions','exceptions','consequences'] as const).map((key)=>item[key] &&
          <div key={key}><dt>{t[key]}</dt><dd>{item[key]}</dd></div>)}</dl>
        {analysis.review.filter(({id,supported,entireList,conditions,exceptions,conclusion})=>
          id===item.evidence && !(supported && entireList && conditions && exceptions && conclusion))
          .map(({id,reason})=><p key={id}>{t.rejected} · {reason}</p>)}
      </li>)}</ol>
      <h5>{t.exam}</h5>
      {analysis.exercises.map((exercise,index)=>{
        const finding=synthesis?.exercises[index]
        return <div key={index}>
          {finding && <p><strong>{t.result[finding.status]}</strong>{finding.reason && ' · '+finding.reason}
            {finding.blockedByBatch && ' · '+t.batchBlocked}</p>}
          <p>{exercise.scenario}</p><p>{exercise.question}</p>
          {finding && finding.status!=='supported' ? <details><summary>{t.exam}</summary><p>{exercise.answer}</p></details> : <p>{exercise.answer}</p>}
          {finding && <EvidenceQuotes refs={finding.refs} module={module} locale={locale}/>}
        </div>
      })}
    </>}
    <h5>{t.questions}</h5>
    {synthesis ? <ul>{synthesis.questions.map(({question,status,answer,reason,refs,blockedByBatch},i)=><li key={i}>
      <p>{question} · <strong>{t.result[status]}</strong></p>
      {answer && <p>{answer}</p>}{reason && <p>{reason}</p>}{blockedByBatch && <p>{t.batchBlocked}</p>}
      <EvidenceQuotes refs={refs} module={module} locale={locale}/>
    </li>)}</ul> :
      <ul>{module.review.aspects.map(({question,status,passages},i)=><li key={i}>{question} · {status==='missing' ? t.missing : t.answer+' '+passages.map((number)=>'#'+number).join(', ')}</li>)}</ul>}
    {synthesis?.unlinkedConnections && <p>{t.unlinkedConnections}</p>}
    {!!synthesis?.connections.length && <section>
      <h5>{t.connections}</h5>
      <ul>{synthesis.connections.map(({kind,text,refs},i)=><li key={i}>
        {t.relation[kind]} · {text}<EvidenceQuotes refs={refs} module={module} locale={locale}/>
      </li>)}</ul>
    </section>}
    {!analysis && module.practice && <><h5>{t.practice}</h5><p>{module.practice}</p></>}
  </>
}

function EvidenceQuotes({refs,module,locale}:{refs:LearningEvidenceRef[];module:LearningModule;locale:Locale}){
  if(!refs.length)return null
  return <details><summary>{learningCopy[locale].answer}</summary><ul>{refs.map(({id,quote,passages})=>{
    const cite=module.evidence?.find((unit)=>unit.id===id)?.quote
    const url=cite?.segments?.find(({passage})=>passages.includes(passage))?.url ?? cite?.url
    const target=url && researchLink(url)
    const label=passages.map((number)=>'#'+number).join(', ')
    return <li key={id}>{target && url ? <a href={target.href+new URL(url).hash} target="_blank" rel="noopener noreferrer">{label}</a> : label}
      <blockquote>{quote}</blockquote>
    </li>
  })}</ul></details>
}

function Diagnostic({diagnostic,locale,usd}:{diagnostic:LearningDiagnostic;locale:Locale;usd:(nanos:number)=>string}){
  const t=learningCopy[locale]
  const {issue,usage,completion}=diagnostic
  return <details>
    <summary>{t.diagnostics}</summary>
    <p>{t.steps[diagnostic.phase]} · {t.request[diagnostic.request]} · {diagnostic.model} · <code>{diagnostic.schema}</code></p>
    {diagnostic.module && <p>{t.module} {diagnostic.module}{diagnostic.batch!==undefined && ' · '+t.batch+' '+diagnostic.batch}</p>}
    {issue && <p>{t.issues[issue.reason]} · {t.field} <code>{issue.path}</code>
      {issue.expected && <> · {t.expected} {issue.expected.type} {issue.expected.min!==undefined && ' ≥ '+issue.expected.min}
        {issue.expected.max!==undefined && ' ≤ '+issue.expected.max}</>}
      {issue.received && <> · {t.received} {issue.received.type} {issue.received.size}</>}
    </p>}
    {completion && <p>{completion.state}{completion.reason && ' · '+completion.reason}</p>}
    {diagnostic.requestId && <p>{t.requestId} <code>{diagnostic.requestId}</code></p>}
    {usage && <p>{t.tokens} {usage.input} / {usage.output} / {usage.reasoning}</p>}
    <p>{diagnostic.costNanos===null ? t.unknownCost : t.spent+' '+usd(diagnostic.costNanos)}</p>
  </details>
}

export function LearningPanel({source,locale,client,academy,halted}:{
  source:DocumentInfo;locale:Locale;client:Client['agents'];academy?:Client['academy'];halted:boolean
}){
  const t=learningCopy[locale]
  const [goal,setGoal]=useState('')
  const [run,setRun]=useState<LearningRun>()
  const [history,setHistory]=useState<Awaited<ReturnType<Client['agents']['learningRuns']>>>([])
  const [programs,setPrograms]=useState<AcademyProgram[]>([])
  const [problem,setProblem]=useState('')
  const [sent,setSent]=useState(false)
  const [busy,setBusy]=useState(false)
  const [researcher,setResearcher]=useState<LearningModel>('gpt-6-luna')
  const [preset,setPreset]=useState(true)
  const [consent,setConsent]=useState(false)
  const [estimate,setEstimate]=useState<{estimate:LearningEstimate;goal:string;locale:Locale;document:string;preset:boolean}>()
  const [checks,setChecks]=useState<{id:string;items:LearningLocalCheck[]}>()
  const [synthesisQuote,setSynthesisQuote]=useState<{id:string;module:number;estimate:LearningEstimate}>()
  const [synthesisConsent,setSynthesisConsent]=useState(false)
  const active=run?.state==='queued' || run?.state==='working'
  const runId=run?.id
  const expectedCoverage=run?.approved ? 'substantive' : 'structural'
  const transferable=run?.modules.flatMap((module,index)=>module.structureComplete && module.review.coverage===expectedCoverage &&
    module.review.citations==='matched' && (!run.approved || module.professional?.synthesis) ? [index] : []) ?? []
  const reviewer=researcher==='gpt-6-luna' ? 'gpt-6.1-terra' : 'gpt-6-luna'
  const cloudGoal=preset ? '' : goal
  const quote=estimate?.goal===cloudGoal && estimate.locale===locale && estimate.document===source.id && estimate.preset===preset &&
    estimate.estimate.researcher===researcher ? estimate.estimate : undefined
  const usd=(nanos: number)=>new Intl.NumberFormat(locale,{style:'currency',currency:'USD',maximumFractionDigits:9}).format(nanos/1e9)

  useEffect(()=>{
    let live=true
    void client.learningRuns(source.id).then((runs)=>{
      if(!live)return
      setHistory(runs)
      if(runs[0])void client.learning(runs[0].id).then((value)=>{if(live)setRun((current)=>current ?? value)},()=>{})
    },()=>{if(live)setProblem(errors[locale].connection_lost)})
    if(academy)void academy.view().then((view)=>{if(live)setPrograms(view.programs.filter(({state})=>state!=='superseded'))},()=>{})
    return ()=>{live=false}
  },[source.id,client,academy,locale])

  useEffect(()=>{
    if(!active || !runId)return
    let live=true
    let pending=false
    const refresh=async()=>{
      if(pending)return
      pending=true
      try{
        const next=await client.learning(runId)
        if(live)setRun(next)
      }catch{
        if(live)setProblem(errors[locale].connection_lost)
      }finally{pending=false}
    }
    const timer=window.setInterval(()=>void refresh(),750)
    return ()=>{live=false;window.clearInterval(timer)}
  },[active,runId,client,locale])

  async function action(work: ()=>Promise<void>){
    setProblem('')
    setBusy(true)
    try{await work()}
    catch(error){
      setProblem(error instanceof ApiError ? error.academyReason ? academyStatus[locale].blocked[error.academyReason] : errors[locale][error.code] :
        errors[locale].connection_lost)
    }finally{setBusy(false)}
  }

  function start(preset: boolean){
    void action(async()=>{
      setSent(false)
      setRun(await client.startLearning(source.id,{locale,preset,goal:preset ? '' : goal}))
      setHistory(await client.learningRuns(source.id))
    })
  }

  const status=run?.state
  return <section aria-label={t.title}>
    <h4>{t.title}</h4>
    <p>{t.method}</p>
    <form onSubmit={(event)=>{event.preventDefault();start(false)}}>
      <label>{t.goal}<textarea value={goal} maxLength={1200} onChange={(event)=>setGoal(event.target.value)} rows={3}/></label>
      <button className="bl-btn" type="submit" disabled={halted || busy || active || !goal.trim()}>{t.start}</button>
      <button className="bl-btn" type="button" disabled={halted || busy || active} onClick={()=>start(true)}>{t.preset}</button>
    </form>
    {source.url?.startsWith('https:') && <details>
      <summary>{t.professional}</summary>
      <label className="mansur-check"><input type="checkbox" checked={preset}
        onChange={(event)=>{setPreset(event.target.checked);setEstimate(undefined);setConsent(false)}}/> {t.preset}</label>
      <label>{t.researcher}<select value={researcher} onChange={(event)=>{setResearcher(event.target.value as LearningModel);setEstimate(undefined);setConsent(false)}}>
        <option value="gpt-6-luna">GPT-6 Luna</option><option value="gpt-6.1-terra">GPT-6.1 Terra</option>
      </select></label>
      <p>{t.reviewer} · {reviewer}</p>
      <button className="bl-btn" type="button" disabled={halted || busy || active || !preset && !goal.trim()} onClick={()=>void action(async()=>{
        setConsent(false)
        setEstimate({estimate:await client.estimateLearning(source.id,{locale,preset,goal:cloudGoal,researcher,reviewer}),
          locale,preset,document:source.id,goal:cloudGoal})
      })}>{t.estimate}</button>
      {quote && <>
        <p role="status">{t.approvedCost} {usd(quote.maximumNanos)} · {t.availableCost} {usd(quote.availableNanos)} · {t.callCount} {quote.calls}</p>
        <label className="mansur-check"><input type="checkbox" checked={consent} onChange={(event)=>setConsent(event.target.checked)}/> {t.budgetConsent}</label>
        <button className="bl-btn" type="button" disabled={halted || busy || active || !consent || quote.maximumNanos>quote.availableNanos}
          onClick={()=>void action(async()=>{
            setSent(false)
            const run=await client.startLearning(source.id,{locale,preset,goal:cloudGoal,researcher,reviewer,cloudConsent:true,
              quote:quote.quote,maximumNanos:quote.maximumNanos})
            setRun(run)
            setConsent(false)
            setEstimate(undefined)
            setHistory(await client.learningRuns(source.id))
          })}>{t.launch}</button>
      </>}
    </details>}
    {history.length>0 && <label>{t.history}<select disabled={active || busy} value={run?.id ?? ''}
      onChange={(event)=>{
        const id=event.target.value
        if(id)void action(async()=>{setSent(false);setRun(await client.learning(id))})
      }}>
      <option value="">—</option>
      {history.map((item)=><option key={item.id} value={item.id}>{new Date(item.at).toLocaleString(locale)} · {item.done}</option>)}
    </select></label>}
    {problem && <p className="mansur-error" role="alert">{problem}</p>}
    {run && status && <section aria-label={t.review}>
      <p role="status">{t[status]} · {run.modules.length}/{run.plan.objectives.length}</p>
      {run.approved && <p>{t.professional} · {(!run.reuse || run.approved.calls>1) && run.approved.researcher+' / '}{run.approved.reviewer}
        {' · '}{t.spent} {usd(run.cost.spent)} · {t.held} {usd(run.cost.held)}</p>}
      {run.reuse && <p>{t.fromSaved} · {t.module} {run.reuse.module}</p>}
      {run.failure && <p role="alert">{errors[locale][run.failure]}</p>}
      {run.diagnostic && <Diagnostic diagnostic={run.diagnostic} locale={locale} usd={usd}/>}
      {run.failure && run.approved && <p>{t.repeat}</p>}
      {Boolean(run.progress?.batches.length) && <details><summary>{t.checkedBatches}</summary>
        {run.progress?.batches.map((batch)=><section key={batch.batch}>
          <h5>{t.module} {batch.module} · {t.batch} {batch.batch}</h5>
          {batch.explanations.map(({evidence,interpretation})=><p key={evidence}>
            {batch.passages.find(({id})=>id===evidence)?.numbers.map((number)=>'#'+number).join(', ')} · {interpretation}
            {batch.review.some(({id,supported,entireList,conditions,exceptions,conclusion})=>id===evidence &&
              !(supported && entireList && conditions && exceptions && conclusion)) && ' · '+t.rejected}
          </p>)}
        </section>)}
      </details>}
      {active && <button className="bl-btn" type="button" disabled={busy} onClick={()=>void action(async()=>setRun(await client.learning(run.id,{action:'pause'})))}>{t.pause}</button>}
      {status==='paused' && (run.approved ? <p>{t.cloudStopped}</p> : <button className="bl-btn" type="button" disabled={halted || busy} onClick={()=>void action(async()=>setRun(await client.learning(run.id,{action:'resume'})))}>{t.resume}</button>)}
      {run.modules.map((module,index)=><details key={index}>
        <summary>{module.title} · {module.review.coverage==='substantive' && !module.professional ? t.structural : t[module.review.coverage]}</summary>
        <dl>
          <dt>{t.authenticity}</dt><dd>{t[module.review.authenticity]}</dd>
          <dt>{t.citations}</dt><dd>{t[module.review.citations]}</dd>
          <dt>{t.norms}</dt><dd>{t[module.review.norms]}</dd>
          <dt>{t.edition}</dt><dd>{t[module.review.edition]}</dd>
        </dl>
        <p>{t.inspected} {module.review.scanned} · {t.extra} {module.review.extraScanned} · {t.editorial} {module.review.editorial} · {t.notes} {module.review.notes}</p>
        <LessonContent module={module} locale={locale}/>
      </details>)}
      {!active && <details>
        <summary>{t.localCheck}</summary>
        <button className="bl-btn" type="button" disabled={busy} onClick={()=>void action(async()=>{
          setChecks({id:run.id,items:await client.learningDiagnostics(run.id)})
        })}>{t.localCheck}</button>
        {checks?.id===run.id && checks.items.map((item)=>{
          const price=synthesisQuote?.id===run.id && synthesisQuote.module===item.module ? synthesisQuote.estimate : undefined
          return <section key={item.module}>
            <h5>{item.title}</h5>
            <p>{t.sourceCheck} {item.verified}/{item.indexed} · {t.checkedUnits} {item.reviewed}</p>
            <ul>{item.questions.map(({text,fragment,passages})=><li key={text}>{text} · {fragment ? t.brokenQuestion :
              passages.length ? passages.map((number)=>'#'+number).join(', ') : t.missing}</li>)}</ul>
            {item.exercises.map(({number,unlinked,passages})=><p key={number}>{t.exerciseNumber} {number} ·
              {' '}{unlinked ? t.unlinked : passages.map((passage)=>'#'+passage).join(', ')}</p>)}
            {item.canReview && <button className="bl-btn" type="button" disabled={halted || busy}
              onClick={()=>void action(async()=>{
                setSynthesisConsent(false)
                setSynthesisQuote({id:run.id,module:item.module,estimate:await client.estimateSynthesis(run.id,item.module)})
              })}>{t.estimateAgain}</button>}
            {price && <>
              <p>{t.synthesis} · {price.reviewer} · {t.approvedCost} {usd(price.maximumNanos)} · {t.availableCost} {usd(price.availableNanos)} · {t.callCount} {price.calls}</p>
              <label className="mansur-check"><input type="checkbox" checked={synthesisConsent}
                onChange={(event)=>setSynthesisConsent(event.target.checked)}/> {price.calls===1 ? t.synthesisConsent : t.completionConsent}</label>
              <button className="bl-btn" type="button" disabled={halted || busy || !synthesisConsent || price.maximumNanos>price.availableNanos}
                onClick={()=>void action(async()=>{
                  setRun(await client.startSynthesis(run.id,item.module,price))
                  setSynthesisConsent(false)
                  setSynthesisQuote(undefined)
                  setSent(false)
                  setHistory(await client.learningRuns(source.id))
                })}>{t.launch}</button>
            </>}
          </section>
        })}
      </details>}
      {status==='completed' && <details>
        <summary>{t.observed}</summary>
        {run.edition && <p role="status">{t.confirmedEdition} · {run.edition.revision} {run.edition.effective ? ' · '+run.edition.effective : ''}</p>}
        <form onSubmit={(event)=>{
          event.preventDefault()
          const data=new FormData(event.currentTarget)
          if(data.get('attested')!=='on')return
          void action(async()=>setRun(await client.learning(run.id,{action:'attest',revision:data.get('revision'),effective:data.get('effective') || null,url:data.get('url')})))
        }}>
          <label>{t.revision}<input type="date" name="revision" defaultValue={source.revised} required/></label>
          <label>{t.effective}<input type="date" name="effective" defaultValue={source.effective} required={Boolean(source.effective || run.plan.legislation)}/></label>
          <label>{t.evidenceUrl}<input type="url" name="url" maxLength={500} required/></label>
          <label className="mansur-check"><input type="checkbox" name="attested" required/> {t.affirm}</label>
          <button className="bl-btn" type="submit" disabled={busy || halted}>{t.saveEdition}</button>
        </form>
      </details>}
      {status==='completed' && academy && <details>
        <summary>{t.send}</summary>
        {sent && <p role="status">{t.sent}</p>}
        {!transferable.length ? <p>{t.noTransfer}</p> : !programs.length ? <p>{t.noProgram}</p> : <form onSubmit={(event)=>{
          event.preventDefault()
          const fields=new FormData(event.currentTarget)
          const modules=fields.getAll('modules').map(Number)
          if(!modules.length){setProblem(t.noTransfer);return}
          void action(async()=>{
            await academy.manage({action:'learning_modules',confirmed:true,study:run.id,program:fields.get('program'),
              edition:fields.get('edition'),published:fields.get('published'),validUntil:fields.get('validUntil'),modules,
              cloud:fields.get('cloud')==='on'})
            setSent(true)
          })
        }}>
          <label>{t.program}<select name="program" required>
            <option value="">—</option>
            {programs.map((program)=><option key={program.id} value={program.id}>{program.title} · v{program.version}</option>)}
          </select></label>
          <fieldset><legend>{t.pick}</legend>
            {transferable.map((index)=><label key={index} className="mansur-check"><input type="checkbox" name="modules" value={index} defaultChecked/> {run.modules[index].title}</label>)}
          </fieldset>
          <label>{t.version}<input name="edition" maxLength={120} defaultValue={source.revised} required/></label>
          <label>{t.published}<input name="published" type="date" defaultValue={source.published} required/></label>
          <label>{t.until}<input name="validUntil" type="date" required/></label>
          {run.approved && run.edition && <label className="mansur-check"><input type="checkbox" name="cloud"/> {t.academyCloud}</label>}
          <button className="bl-btn" type="submit" disabled={busy || halted}>{t.send}</button>
        </form>}
      </details>}
    </section>}
  </section>
}
