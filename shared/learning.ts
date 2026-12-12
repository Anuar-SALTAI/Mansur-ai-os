import type { ProviderCompletion,StructuredIssue } from './agents.ts'
import type { ErrorCode,Locale,Usage } from './protocol.ts'

export const learningModuleLimit = 6
export const learningRunLimit = 12

export type LearningScope = { kind: 'article' | 'section' | 'chapter'; number: string }
export type LearningObjective = { title: string; scope?: LearningScope; aspects: string[] }
export type LearningPlan = { locale: Locale; objectives: LearningObjective[]; legislation?: true }
export type LearningKind = 'rule' | 'definition' | 'requirement' | 'restriction' | 'exception' | 'editorial' | 'note'
export type LearningCitation = {
  passage: number; kind: LearningKind; quote: string; url?: string; heading?: string; page?: number; clause?: string
  segments?: {passage:number;quote:string;page?:number;url?:string}[]
}
export type LessonEvidence = { id: number; quote: LearningCitation; complete: boolean; listItems: string[] }
export type LessonExplanation = { evidence: number; interpretation: string; conditions: string; exceptions: string; consequences: string; items: string[] }
export type LessonExercise = { scenario: string; question: string; answer: string; evidence: number[] }
export type LessonReview = { id: number; supported: boolean; entireList: boolean; items: boolean[];
  conditions: boolean; exceptions: boolean; conclusion: boolean; reason: string }
export type LearningModel = 'gpt-6-luna' | 'gpt-6.1-terra'
export type LearningPhase = 'plan' | 'research' | 'review' | 'synthesis'
export type LearningEvidenceRef = {id:number;quote:string;passages:number[]}
export type SynthesisStatus = 'missing' | 'partial' | 'supported' | 'conflict'
export type SynthesisFinding = {status:SynthesisStatus;reason:string;refs:LearningEvidenceRef[];blockedByBatch?:true}
export type LearningSynthesis = {
  questions: (SynthesisFinding & {question:string;answer:string})[]
  exercises: (SynthesisFinding & {number:number})[]
  connections: {kind:'condition'|'exception'|'consequence'|'conflict';text:string;refs:LearningEvidenceRef[]}[]
  unlinkedConnections?:true
}
export type LearningReuse = {run:string;module:number}
export type LearningLocalCheck = {
  module:number;title:string;verified:number;indexed:number;reviewed:number;canReview:boolean
  questions:{text:string;fragment:boolean;passages:number[]}[]
  exercises:{number:number;passages:number[];unlinked:boolean}[]
}
export type LearningDiagnostic = {
  phase: LearningPhase; model: LearningModel; schema: string; module?: number; batch?: number
  code: ErrorCode; issue?: StructuredIssue; requestId?: string; request: 'input' | 'generation'
  completion?: ProviderCompletion; usage?: Usage; costNanos: number | null
}
export type LearningCheckpoint = {
  module: number; batch: number; explanations: LessonExplanation[]; exercise: LessonExercise
  review: LessonReview[]; questions: { id: number; answered: boolean }[]; practice: boolean
  passages: {id:number;numbers:number[]}[]
}
export type LearningDraft = {module:number;batch:number;source:string;supplement:number[];
  explanations:Record<string,Omit<LessonExplanation,'evidence'>>;exercise:LessonExercise}
export type LearningProgress = { questions?: string[][]; batches: LearningCheckpoint[]; drafts?:LearningDraft[] }
export type LearningEstimate = { quote: string; maximumNanos: number; availableNanos: number; calls: number;
  researcher: LearningModel; reviewer: LearningModel; researcherTariff: string; reviewerTariff: string }
export type LearningModule = {
  title: string; scope?: LearningScope; theory: LearningCitation[]; requirements: LearningCitation[]; restrictions: LearningCitation[]
  exceptions: LearningCitation[]; controls: string[]; example: string; practice: string
  evidence?: LessonEvidence[]; structureComplete?: boolean
  professional?: { explanations: LessonExplanation[]; exercises: LessonExercise[]; review: LessonReview[]; reviewer: LearningModel;
    batches?: {units:number[];practice:boolean;questions?:LearningCheckpoint['questions']}[];synthesis?:LearningSynthesis }
  review: {
    authenticity: 'publisher' | 'public' | 'import'; citations: 'matched' | 'insufficient'; norms: 'grounded' | 'insufficient'
    coverage: 'substantive' | 'structural' | 'partial' | 'missing'; aspects: { question: string; status: 'supported' | 'missing'; passages: number[] }[]
    edition: 'unconfirmed' | 'different' | 'declared_match'; scanned: number; extraScanned: number; editorial: number; notes: number;
  }
}
export type EditionCheck = { revision: string; effective?: string; url: string; checkedAt: number }
export type LearningRun = {
  id: string; document: string; fingerprint: string; created: number; updated: number; plan: LearningPlan
  modules: LearningModule[]; state: 'queued' | 'working' | 'paused' | 'completed' | 'failed'; edition?: EditionCheck
  mode: 'local_text_review' | 'professional'; cost: { spent: number; held: number }
  approved?: LearningEstimate; failure?: ErrorCode; diagnostic?: LearningDiagnostic; progress?: LearningProgress; reuse?: LearningReuse
}

const scopeNumber = '\\d{1,3}(?:[-–‑.]\\d{1,3})?'
const locator = new RegExp('(?:^|[^\\p{L}\\p{N}])(?:(статья|стать[июе]|статьи|ст\\.|article|section|раздел|раздела|глава|глав[ыеу]|chapter)\\s*('+
  scopeNumber+')|('+scopeNumber+')[-–‑ ]*(бап|баб|тарау|бөлім))(?=$|[^\\p{L}\\p{N}])','iu')

export function learningScope(text: string): LearningScope | undefined {
  const match=locator.exec(text)
  if(!match)return
  const name=(match[1] ?? match[4]).toLowerCase()
  const kind=/^ст|^article|^ба/iu.test(name) ? 'article' : /глав|chapter|тарау/iu.test(name) ? 'chapter' : 'section'
  return {kind,number:(match[2] ?? match[3]).replace(/[–‑]/gu,'-')}
}
export function sameLearningScope(left: LearningScope | undefined,right: LearningScope | undefined) {
  return Boolean(left && right && left.kind===right.kind && left.number===right.number)
}

const tender: Record<Locale,readonly [number,string,...string[]][]> = {
  ru:[
    [10,'Способы государственных закупок','Какие способы перечислены или описаны?','Как выбирают или применяют способы?'],
    [7,'Ограничения участия','Кто не может участвовать или когда действует ограничение?','Какие обстоятельства или исключения указаны?'],
    [11,'Квалификационные требования к поставщикам','Какие требования к квалификации установлены?','Как подтверждается соответствие требованиям?'],
    [17,'Заключение и исполнение договора','Как заключается или подписывается договор?','Как исполняется договор и какие условия нужно проверить?'],
  ],
  kk:[
    [10,'Мемлекеттік сатып алу тәсілдері','Қандай тәсілдер аталған?','Тәсілдерді қалай таңдайды немесе қолданады?'],
    [7,'Қатысуға қойылатын шектеулер','Кім қатыса алмайды немесе шектеу қашан қолданылады?','Қандай жағдайлар немесе ерекшеліктер көрсетілген?'],
    [11,'Жеткізушілерге қойылатын біліктілік талаптары','Қандай біліктілік талаптары белгіленген?','Талаптарға сәйкестік қалай расталады?'],
    [17,'Шарт жасасу және оны орындау','Шарт қалай жасалады немесе қол қойылады?','Шарт қалай орындалады және қандай талаптар тексеріледі?'],
  ],
}

export function planLearning(locale: Locale,goal: string,preset?: boolean): LearningPlan {
  if(preset)return {locale,legislation:true,objectives:tender[locale].map(([number,title,...aspects])=>({title,scope:{kind:'article',number:String(number)},aspects}))}
  const blocks=goal.split(/[\n;]+|(?<=[?!])\s+/u).map((item)=>item.trim()).filter(Boolean).slice(0,learningModuleLimit+1)
  return {locale,objectives:blocks.map((title)=>({title,scope:learningScope(title),aspects:[controlQuestion(locale,title)]}))}
}

export function standaloneQuestion(text:string) {
  const value=text.trim()
  const interrogative=/(?:^|[^\p{L}])(?:как|како\p{L}*|каки\p{L}*|какая|какую|каком|когда|зачем|почему|где|кто|что|чем|куда|откуда|сколько|ли|можно|допустимо|нужно|қалай|қандай|қай\p{L}*|қашан|неше|не(?:ні|ге|ден|мен)?|кім\p{L}*|what|which|when|where|why|how|who|whether)(?=$|[^\p{L}])/iu
  return value.endsWith('?') && !/^(?:и|или|а также|және|немесе|сондай-ақ|and|or)\s/iu.test(value) &&
    (value.match(/[\p{L}\p{N}]+/gu)?.length ?? 0)>=2 &&
    (interrogative.test(value) || /\s(?:ма|ме|ба|бе|па|пе)\?$/iu.test(value))
}

export function controlQuestion(locale:Locale,title:string) {
  if(standaloneQuestion(title))return title
  const topic=title.replace(/[.!?]+$/u,'')
  return locale==='kk' ? '«'+topic+'» тақырыбын дереккөз қалай түсіндіреді?' : 'Как источник раскрывает тему «'+topic+'»?'
}
