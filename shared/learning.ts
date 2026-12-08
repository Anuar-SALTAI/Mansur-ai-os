import type { Locale } from './protocol.ts'

export const learningModuleLimit = 6
export const learningRunLimit = 12

export type LearningScope = { kind: 'article' | 'section' | 'chapter'; number: string }
export type LearningObjective = { title: string; scope?: LearningScope; aspects: string[] }
export type LearningPlan = { locale: Locale; objectives: LearningObjective[]; legislation?: true }
export type LearningKind = 'rule' | 'definition' | 'requirement' | 'restriction' | 'exception' | 'editorial' | 'note'
export type LearningCitation = {
  passage: number; kind: LearningKind; quote: string; url?: string; heading?: string; page?: number; clause?: string
}
export type LearningModule = {
  title: string; scope?: LearningScope; theory: LearningCitation[]; requirements: LearningCitation[]; restrictions: LearningCitation[]
  exceptions: LearningCitation[]; controls: string[]; example: string; practice: string
  review: {
    authenticity: 'publisher' | 'public' | 'import'; citations: 'matched' | 'insufficient'; norms: 'grounded' | 'insufficient'
    coverage: 'substantive' | 'partial' | 'missing'; aspects: { question: string; status: 'supported' | 'missing'; passages: number[] }[]
    edition: 'unconfirmed' | 'different' | 'declared_match'; scanned: number; extraScanned: number; editorial: number; notes: number;
  }
}
export type EditionCheck = { revision: string; effective?: string; url: string; checkedAt: number }
export type LearningRun = {
  id: string; document: string; fingerprint: string; created: number; updated: number; plan: LearningPlan
  modules: LearningModule[]; state: 'queued' | 'working' | 'paused' | 'completed' | 'failed'; edition?: EditionCheck
  mode: 'local_text_review'; cost: { spent: 0; held: 0 }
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
  return {locale,objectives:blocks.map((title)=>{
    const aspects=title.split(/\s+(?:и|а также|және|сондай-ақ)\s+/iu).map((part)=>part.trim()).filter((part)=>part.length>=8).slice(0,4)
    return {title,scope:learningScope(title),aspects:aspects.length ? aspects : [title]}
  })}
}
