import { setTimeout } from 'node:timers/promises'
import type { ModelProvider, ModelRequest } from './model.ts'

export class MockProvider implements ModelProvider {
  async *stream({ messages, locale, signal }: ModelRequest) {
    const input = messages.at(-1)?.content ?? ''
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
