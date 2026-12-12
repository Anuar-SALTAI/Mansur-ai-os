import { setTimeout } from 'node:timers/promises'
import { mockRoleReply } from '../agents/roles.ts'
import type { ModelProvider, ModelRequest } from './model.ts'

export class MockProvider implements ModelProvider {
  async *stream({ messages, locale, signal, instructions, structured }: ModelRequest) {
    const input = messages.at(-1)?.content ?? ''
    if (instructions.startsWith('MANSUR_FACTORY_TRIAL_V1\n')) {
      signal.throwIfAborted()
      const { input: task } = JSON.parse(input) as { input: string }
      const configuration = instructions.split('\n').at(-1)!.slice('Approved specialist configuration: '.length)
      const { specialization } = JSON.parse(configuration) as { specialization: string }
      yield JSON.stringify({
        answer: specialization + ' · ' + task.slice(0, 240),
        limitations: locale === 'kk' ? 'Бұл пәндік бағалаусыз жергілікті сынақ.' : 'Локальная проверка исполнения без предметной оценки.',
        evidence: [task.slice(0, 240)],
      })
      return
    }
    if (structured?.name === 'mansur_academy_exam_v1' || structured?.name === 'mansur_academy_answer_v1' || structured?.name === 'mansur_academy_review_v1') {
      signal.throwIfAborted()
      const limitations = locale === 'kk' ? 'Жергілікті техникалық сынақ.' : 'Локальный технический прогон.'
      if (structured.name === 'mansur_academy_review_v1') yield JSON.stringify({ accepted: true, feedback: limitations })
      else yield JSON.stringify({ answer: limitations, limitations, evidence: [] })
      return
    }
    const role = mockRoleReply(input, instructions, locale)
    if (role) { signal.throwIfAborted(); yield JSON.stringify(role); return }
    const preview = Array.from(input).slice(0, 160).join('')
    const kazakh = /[әғқңөұүһі]/iu.test(input) || (!/[а-яё]/iu.test(input) && locale === 'kk')
    const answer = kazakh
      ? `Сұрауыңыз қабылданды: «${preview}». Бұл жергілікті сынақ режимі. Мансұр сыртқы модельге қосылмайды.`
      : `Запрос принят: «${preview}». Это локальный тестовый режим. Мансур работает без подключения к внешней модели.`
    for (const word of answer.match(/\S+\s*/gu) ?? []) {
      await setTimeout(35, undefined, { signal })
      yield word
    }
  }
}
