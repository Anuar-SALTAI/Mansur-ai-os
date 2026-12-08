import { researchTokens } from '../../shared/research-plan.ts'
import { learningScope, type LearningKind } from '../../shared/learning.ts'

const lexicon = [
  ['тәсіл','усул','способ','әдіс','метод','method','конкурс','аукцион','тендер','баға','котировк','бір көз','источник закуп'],
  ['сатып алу','закуп','procurement','заказчик','тапсырыс беруш'],
  ['жабдықтаушы','жеткізуш','поставщик','қатысушы','участник','supplier'],
  ['қатысуға','қатыспа','участ','допуск','өтінім','заявк','bid'],
  ['шекте','тыйым','огранич','запрещ','не вправе','не допуска','қатыса алмай','restricted'],
  ['біліктіл','квалификац','тәжірибе','квалифиц','qualification'],
  ['талап','обязан','требован','міндет','должен','required'],
  ['раста','дәлел','подтверж','соответств','сәйкестік','сертификат','справк','certificate','prove'],
  ['шарт','договор','келісімшарт','контракт','contract'],
  ['жасас','заключен','заключат','заключает','подпис','қол қой','қол қоя','согласован','agreement'],
  ['орында','исполн','выполн','доставк','жеткізі','поставк','қабылдау','приемк','perform'],
  ['ерекшелік','қоспағанда','исключен','кроме','except'],
  ['жағдай','обстоятельств','услови','при наличии','случа','негіз','case'],
  ['мерзім','срок','deadline','күнтізб','календар','кезең','период'],
  ['дата','күні','редакц','актуальн','қолданыс','срок действия','өзгеріс','revision'],
  ['анықтама','ұғым','определен','означает','термин','term'],
  ['қауіпсіз','безопасн','қорғау','защит','safety','secure'],
  ['төлем','ақы','оплат','платеж','расчет','payment','cost','стоимост','құны'],
  ['құжат','документ','құжаттар','document','record'],
  ['үлгі','мысал','на примере','сценар','воркфлоу','example','scenario'],
  ['өлше','измер','датчик','сенсор','sensor','measurement'],
  ['дәлді','калибр','точност','calibrat','precision'],
] as const
const noise=/^(?:какие|какая|какой|каково|как|когда|что|кто|где|указан[оы]?|стать[яеийю]|глав[аеуы]|раздел[аеуы]?|қандай|қалай|қашан|қойылатын|бап[та]*|көрсетілген|қанша|кім|не|для|при|по|или|котор[а-я]+|what|when|how|article|section|chapter)$/iu
const stop = (word: string) => word.length<3 || noise.test(word) || /^\d+$/u.test(word)
const normalize=(text: string)=>' '+researchTokens(text).join(' ')+' '
const terms=(text: string)=>[...new Set(researchTokens(text).filter((word)=>!stop(word)))].slice(0,22)
const concepts=(text: string)=>new Set(lexicon.flatMap((aliases,index)=>aliases.some((alias)=>text.includes(' '+alias)) ? [index] : []))
export function bilingualQuery(text: string) {
  const sets=concepts(normalize(text))
  return [...new Set([...terms(text),...Array.from(sets).flatMap((id)=>lexicon[id].flatMap(researchTokens))])].slice(0,64)
}
export function semanticRank(text: string) {
  return rankAgainst(terms(text),concepts(normalize(text)))
}

export function aspectRanks(aspects: string[]) {
  const signatures=aspects.map((text)=>({ words:terms(text), concepts:concepts(normalize(text)) }))
  return signatures.map((signature,index)=>{
    const others=signatures.filter((_,n)=>n!==index)
    const words=signature.words.filter((word)=>!others.some((entry)=>entry.words.includes(word)))
    const unique=new Set([...signature.concepts].filter((concept)=>!others.some((entry)=>entry.concepts.has(concept))))
    return words.length || unique.size ? rankAgainst(words,unique) : rankAgainst(signature.words,signature.concepts)
  })
}

function rankAgainst(topic: string[],expected: Set<number>) {
  return (candidate: string) => {
    const normalized=normalize(candidate)
    const found=concepts(normalized)
    let score=0
    for (const term of topic) {
      if(normalized.includes(' '+term+' '))score+=4
      else if(term.length>=6 && normalized.includes(' '+term.slice(0,-2)))score+=2
    }
    for(const id of expected)if(found.has(id))score+=3
    return score
  }
}

const editorial=/^(?:\(?\s*)?(?:сноск[аи]|редакционн\p{L}*\s+сноск\p{L}*|(?:в\s+)?редакци[ия]\s+(?:закона|от)|исключен[ао]?\s+законом|изложен[ао]?\s+в\s+редакции|редакциялық\s+ескерту)/iu
const amendment=/(?:в\s+редакции\s+(?:закона|от)|изменени\p{L}*\s+внесен|внесен\p{L}*\s+законом|дополнен\p{L}*\s+законом|сноска\s*[.\-:–]|(?:заңымен|заңға)\s+.{0,35}(?:өзгеріс|редакция)|жаңа\s+редакцияда|өзгеріс(?:тер)?\s+енгізілді)/iu
const notes=/^(?:\(?\s*)?(?:примечани[ея]|справочно|ескертпе|ескерту\s*[.\-:–]|анықтама үшін|note\s*:)/iu
const exception=/(?:за исключением|исключение составляет|не распространяется|кроме|қоспағанда|қолданылмайды|ерекшелік|except(?:ion)?\b)/iu
const restriction=/(?:не допуска[ею]|не вправе|запрещ|не имеет права|ограничен|тыйым|құқығы жоқ|қатыса алмай|жол берілмейді|prohibited|shall not)/iu
const requirement=/(?:обязан|долж[еын]|требован|подлежит|представля[ею]|предоставля[ею]|міндетті|талап|қажет|ұсынады|shall\b|must\b)/iu
const definition=/(?:означает|понимается|определяется как|поняти|дегеніміз|ұғым|means\b|is defined as)/iu
const boundaries=/(?<=\S)\s+(?=(?:Сноска|Редакционная сноска|Ескерту|Ескертпе|Примечание)\s*[.\-:–])/iu

export function classify(text: string): LearningKind {
  const body=text.replace(/^\d+(?:\.\d+)*[.)]\s*/u,'')
  if(editorial.test(body) || amendment.test(body) && (learningScope(body) || /^(?:пункт|подпункт|тармақ|ескерту)/iu.test(body)))return 'editorial'
  if(notes.test(body))return 'note'
  if(exception.test(body))return 'exception'
  if(restriction.test(body))return 'restriction'
  if(requirement.test(body))return 'requirement'
  if(definition.test(body))return 'definition'
  return 'rule'
}

export function meaningfulLines(text: string) {
  return text.split('\n').flatMap((line)=>line.split(boundaries)).map((line)=>line.trim()).filter(Boolean)
}

export function isLocatorHeading(text: string) {
  return /^(?:статья|article|раздел|глава|section|chapter)\s+\d|^\d+[\s.–‑-]*(?:бап|тарау|бөлім)(?=$|[^\p{L}])/iu.test(text.trim()) &&
    classify(text)!=='editorial'
}
