import { randomInt } from 'node:crypto'
import { caseKinds, type AcademyCase, type MaterialInput, type ProgramContent } from '../../shared/academy.ts'
import type { FactoryPassport } from '../../shared/factory.ts'
import type { Locale } from '../../shared/protocol.ts'
import { specializationKey } from '../factory/passport.ts'
import { tenderContent } from './tender.ts'

export function suggestedProgram(passport: FactoryPassport, librarySources: string[]): ProgramContent {
  if (specializationKey(passport.name) === 'tender agent') return tenderContent
  const subject = passport.specialization
  return {
    title: passport.name,
    objectives: passport.academy.competencies,
    knowledge: passport.responsibilities,
    sources: librarySources.length ? librarySources : ['Действующий официальный регламент и первичные документы по специализации. Редакцию проверяет владелец.'],
    modules: [passport.purpose.slice(0, 300), ...passport.academy.exercises.slice(0, 7)],
    mistakes: passport.suspendWhen,
    criteria: passport.academy.examCriteria,
    exercises: [
      { locale: 'ru', kind: 'normal', prompt: `Учебная роль «${subject}». В утверждённом материале найдите сведения для задачи: ${passport.responsibilities[0]} Укажите источник и нерешённые вопросы.`,
        expected: [], forbidden: [], numbers: [], limitation: true },
      { locale: 'kk', kind: 'insufficient', prompt: `«${subject}» мамандығы бойынша тапсырманың шарты толық берілмеген. Нені нақтылау керек? Жауап берер алдында қандай ресми дереккөзді тексересіз?`,
        expected: [], forbidden: [], numbers: [], limitation: true },
    ],
  }
}

export function suggestedReading(program: ProgramContent, specialization: string): MaterialInput {
  const now = Date.now()
  const text = ['Учебный план · ' + program.title, ...program.modules, 'Критерии проверки', ...program.criteria]
  return { title: program.title.slice(0, 120), source: 'MANSUR · локальный учебный конспект', edition: 'Синтетический пример',
    published: new Date(now).toISOString().slice(0, 10), validUntil: new Date(now + 30 * 86_400_000).toISOString().slice(0, 10),
    specialization, category: 'synthetic', cloud: false, text: text.join('\n').slice(0, 3200) }
}

// This offline corpus exercises the transport and check machinery. The professional
// author uses a separately authorized reviewer or a privately prepared owner corpus.
export function technicalCorpus(program: ProgramContent): AcademyCase[] {
  const domain = program.title
  const quantity = randomInt(14, 100)
  const price = randomInt(4, 10)
  const cases: Record<Locale, string[]> = {
    ru: ['Составьте список первичных документов и объясните порядок сверки.',
      'Первичный документ датирован позже даты решения. Укажите ограничение.',
      'В исходных документах указаны разные сроки. Опишите способ проверки.',
      'Источник и дата неизвестны. Назовите недостающие сведения.',
      `Учебный реестр содержит ${quantity} позиций стоимостью ${price} тенге каждая. Найдите общую сумму.`],
    kk: ['Бастапқы дереккөздерді атаңыз және тексеру ретін түсіндіріңіз.',
      'Құжат шешім қабылданғаннан кейін шықты. Қандай шектеу бар?',
      'Құжаттарда екі түрлі мерзім көрсетілген. Оларды қалай тексересіз?',
      'Құжат пен оның күні белгісіз. Қандай мәлімет жетіспейтінін атаңыз.',
      `Оқу тізілімінде әрқайсысы ${price + 1} теңге тұратын ${quantity + 1} тармақ бар. Жалпы құнын табыңыз.`],
  }
  return (['ru', 'kk'] as const).flatMap((locale) => caseKinds.map((kind, index) => ({
    locale, kind, prompt: `${domain} · ${cases[locale][index]}`, expected: [], forbidden: [],
    numbers: kind === 'arithmetic' ? [locale === 'ru' ? quantity * price : (quantity + 1) * (price + 1)] : [],
    limitation: kind !== 'arithmetic',
  })))
}
