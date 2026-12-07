import { isPublicRegion, researchFacets, researchTokens, type Facet, type PublicSearchPlan } from '../../shared/research-plan.ts'
import { hit, type Evidence } from './sources.ts'

const measureFacets = new Set<Facet>(['births', 'deaths', 'naturalGrowth', 'migration'])
const periodBasis = /(?:қаңтар|ақпан|наурыз|сәуір|мамыр|маусым|шілде|тамыз|қыркүйек|қазан|қараша|желтоқсан|тоқсан|жартыжыл|январ|феврал|март|апрел|июн|июл|август|сентябр|октябр|ноябр|декабр|квартал|полугоди|годов|полный год|january|february|march|april|\bmay\b|june|july|august|september|october|november|december|quarter|annual|full year|same period)/iu

function topics(plan: PublicSearchPlan) { return plan.facets.filter((item) => !isPublicRegion(item)) }
function tokensHave(words: readonly string[], term: string) {
  return words.some((word) => word === term || (Math.min(word.length, term.length) >= 5 && word.slice(0, 5) === term.slice(0, 5)))
}

function authorityCountry(url: string) { return /(?:^|\.)kz$/u.test(new URL(url).hostname) }

export function relevance(candidate: Evidence, plan: PublicSearchPlan, seed = false) {
  if (seed) return 30
  const headline = researchTokens(candidate.source.title)
  const content = researchTokens(candidate.text)
  const headlineFacets = researchFacets(headline)
  const bodyFacets = researchFacets(content)
  const regions = plan.facets.filter(isPublicRegion)
  const matchesRegion = (region: Facet) => headlineFacets.includes(region) || bodyFacets.includes(region) ||
    (region === 'kazakhstan' && candidate.source.official && authorityCountry(candidate.source.url))
  if (regions.length && !regions.some(matchesRegion)) return 0
  const wanted = topics(plan)
  const titleScore = wanted.filter((item) => headlineFacets.includes(item)).length
  const bodyScore = wanted.filter((item) => bodyFacets.includes(item)).length
  const termScore = plan.terms.filter((term) => tokensHave(headline, term) || tokensHave(content, term)).length
  if (!titleScore && !bodyScore && !termScore) return 0
  if (plan.official && !candidate.source.official) return 0
  const periodScore = plan.years.filter((year) => headline.includes(year) || content.includes(year)).length
  return titleScore * 5 + bodyScore * 3 + termScore + periodScore * 2 + Number(candidate.source.official) * 6 +
    regions.filter((region) => headlineFacets.includes(region)).length * 2 + Number(candidate.source.read) * 2
}

export function agentSourceMatch(candidate: Evidence, plan: PublicSearchPlan) {
  if (!relevance(candidate,plan)) return false
  const terms = plan.terms.filter((term)=>! /^(?:официаль|ресми|official|current|latest|қазіргі|актуальн|текущ)/u.test(term))
  if (terms.length < 2) return true
  const title = researchTokens(candidate.source.title)
  const body = researchTokens(candidate.text)
  const matches = terms.filter((term)=>tokensHave(title,term) || tokensHave(body,term)).length
  return matches >= 2 || matches >= 1 && topics(plan).some((topic)=>researchFacets(title).includes(topic))
}

export function sufficientEvidence(evidence: readonly Evidence[], plan: PublicSearchPlan) {
  const read = evidence.filter(({ source, text }) => source.read && text.trim().length >= 48)
  if (!read.length) return false
  const regions = plan.facets.filter(isPublicRegion)
  if (regions.length > 1) {
    const covered = researchFacets(researchTokens(read.map(({ source, text }) => source.title + ' ' + text).join(' ')))
    if (!regions.every((region) => covered.includes(region))) return false
  }
  if (!plan.comparison && !plan.official && !plan.years.length) {
    const wanted = topics(plan)
    return read.some((item) => {
      if (item.source.official) return true
      const words = researchTokens(item.source.title + ' ' + item.text)
      const covered = researchFacets(words)
      return wanted.length ? wanted.every((facet) => covered.includes(facet)) : plan.terms.some((term) => tokensHave(words, term))
    }) || read.length >= 2
  }
  if (!plan.comparison && !plan.years.length) return read.some(({ source }) => source.official)
  const requested = plan.facets.filter((item) => measureFacets.has(item))
  return read.some(({ source, text }) => {
    if (plan.official && !source.official) return false
    const words = researchTokens(text)
    const facets = researchFacets(words)
    return plan.years.every((year) => words.includes(year)) && requested.every((item) => facets.includes(item)) &&
      (!plan.comparison || (periodBasis.test(text) && words.filter((word) => /^\d{2,}$/u.test(word)).length >= Math.max(4, requested.length * 2)))
  })
}

export function kazakhstanSources(plan: PublicSearchPlan) {
  if (!plan.facets.includes('kazakhstan')) return []
  const { areas, language } = plan
  const lang = language === 'kk' ? '' : '/' + language
  const sources: { url: string; title: string }[] = []
  if (areas.includes('demography') || areas.includes('statistics')) {
    sources.push({ url: 'https://stat.gov.kz' + lang + '/', title: 'Қазақстан ұлттық статистика бюросы · Kazakhstan population and statistics' })
    if (areas.includes('demography')) sources.push({
      url: 'https://stat.gov.kz' + lang + '/industries/social-statistics/demography/',
      title: 'Қазақстан · Демографиялық статистика · Kazakhstan demographic statistics',
    })
  }
  if (areas.includes('procurement')) {
    sources.push({ url: 'https://www.goszakup.gov.kz' + (language === 'kk' ? '/kz' : '/ru') + '/',
      title: 'Қазақстан мемлекеттік сатып алу · Государственные закупки Казахстана' })
    sources.push({ url: 'https://adilet.zan.kz/' + (language === 'kk' ? 'kaz' : 'rus') + '/docs/Z2400000106',
      title: 'Қазақстан мемлекеттік сатып алу заңы · Закон Казахстана о государственных закупках' })
  }
  if (areas.includes('law')) sources.push({
    url: 'https://adilet.zan.kz/' + (language === 'kk' ? 'kaz' : language === 'ru' ? 'rus' : 'eng'),
    title: 'Әділет · Қазақстан заңнамасы · Kazakhstan legislation',
  })
  if (areas.includes('currency')) {
    const rates = plan.facets.includes('rates') && !plan.facets.includes('currency')
    sources.push({
      url: rates ? 'https://nationalbank.kz/ru/' : 'https://nationalbank.kz/ru/exchangerates/ezhednevnye-oficialnye-rynochnye-kursy-valyut/',
      title: rates ? 'Национальный Банк Казахстана · базовая ставка' : 'Қазақстан Ұлттық Банкі · официальные курсы валют Казахстана',
    })
  }
  if (areas.includes('government')) sources.push({
    url: 'https://www.gov.kz/', title: 'Қазақстан Үкіметі · Government of Kazakhstan',
  })
  return sources.flatMap(({ url, title }) => {
    const source = hit(url, title)
    return source ? [source] : []
  })
}

export function governmentDomain(plan: PublicSearchPlan, iteration: number) {
  if (plan.facets.filter(isPublicRegion).length > 1) return
  const hosts = [...new Set(kazakhstanSources(plan).map(({ source }) => new URL(source.url).hostname.replace(/^www\./u, '')))]
  return hosts[iteration] ?? hosts[0]
}
