export type VoiceCommand = 'stop' | 'stop-speech' | 'pause' | 'resume' | 'mic-off'
  | 'replay' | 'louder' | 'quieter' | 'faster' | 'slower' | 'clarify'

// Match complete clauses with a closed grammar.
const grammar: readonly [Exclude<VoiceCommand, 'clarify'>, readonly RegExp[]][] = [
  ['stop', [/^(?:заверши|закончи|прекрати|закрой) (?:этот )?(?:диалог|разговор|голосовой сеанс|беседу)$/u,
    /^(?:(?:осы )?(?:диалогті|диалогты|әңгімені|сеансты) (?:аяқта|аякта|тоқтат)|(?:сөйлесуді|сойлесуді) аяқта)$/u]],
  ['stop-speech', [/^(?:(?:останови|прерви|выключи) (?:озвучивание|озвучку|воспроизведение|чтение|ответ)|перестань (?:говорить|читать))$/u,
    /^(?:жауапты|оқуды|дыбыстауды) (?:тоқтат|токтат|үзе тұр)$/u]],
  ['pause', [/^(?:пауза|сделай паузу|поставь (?:диалог|разговор) на паузу|приостанови (?:диалог|разговор))$/u,
    /^(?:кідіріс жаса|үзіліс жаса|сәл кідіре тұр|диалогті кідірте тұр|әңгімені кідірте тұр)$/u]],
  ['resume', [/^(?:возобнови|продолжи) (?:диалог|разговор|голосовой сеанс)$/u,
    /^(?:диалогті|диалогты|әңгімені|сөйлесуді) (?:жалғастыр|жалгастыр)$/u]],
  ['mic-off', [/^(?:(?:выключи|отключи|заглуши) микрофон|микрофон выключи)$/u,
    /^(?:микрофонды (?:өшір|ошір|ажырат|сөндір)|микрофонды өшіріп таста)$/u]],
  ['replay', [/^(?:повтори|повтори (?:ответ|последний ответ)|скажи (?:это )?ещё раз|скажи (?:это )?еще раз)$/u,
    /^(?:қайта айтшы|қайта айт|кайта айтшы|қайталап айтшы|соңғы жауапты қайтала|жауапты қайтала)$/u]],
  ['louder', [/^(?:говори громче|сделай громче|прибавь громкость|увеличь громкость)$/u,
    /^(?:дауысты көтер|дауысты күшейт|қаттырақ сөйле|қаттырек айт)$/u]],
  ['quieter', [/^(?:говори тише|сделай тише|убавь громкость|уменьши громкость)$/u,
    /^(?:дауысты бәсеңдет|дауысты азайт|бәсеңірек сөйле|ақырын сөйле)$/u]],
  ['faster', [/^(?:говори быстрее|читай быстрее|увеличь скорость(?: речи)?|ускорь речь)$/u,
    /^(?:жылдамырақ сөйле|тезірек айт|сөйлеу жылдамдығын арттыр)$/u]],
  ['slower', [/^(?:говори медленнее|читай медленнее|уменьши скорость(?: речи)?|замедли речь)$/u,
    /^(?:баяуырақ сөйле|баяу айт|сөйлеу жылдамдығын азайт)$/u]],
]

function commandClause(normalized: string, paused: boolean): VoiceCommand | undefined {
  const address = /^(?:эй )?(?:мансұр|мансур|мансор)[, ]+?(?=[а-яёәіңғүұқөһ])/u.exec(normalized)
  let phrase = address ? normalized.slice(address[0].length) : normalized
  phrase = phrase.replace(/^(?:пожалуйста|өтінемін),? /u, '').replace(/,? (?:пожалуйста|өтінемін)$/u, '')
  if (address && /^(?:стоп|остановись|тоқта|токта)$/u.test(phrase)) return 'clarify'
  if (paused && /^(?:продолжай|жалғастыр|жалгастыр)$/u.test(phrase)) return 'resume'
  for (const [action, forms] of grammar) {
    if (forms.some((form) => form.test(phrase))) return action
  }
}


const finishRepair = 'көп аяқта'
const kazakhFinish = /^(?:(?:осы )?(?:диалогті|диалогты|әңгімені|сеансты|сөйлесуді) (?:аяқта|аякта|тоқтат))$/u

export function voiceCommand(transcript: string, paused = false): VoiceCommand | undefined {
  if (transcript.length > 128 || /[«»"'„“”‘’`?:;\r\n]/u.test(transcript)) return undefined
  const normalized = transcript.normalize('NFC').trim().toLowerCase().replace(/[ \t]+/gu, ' ')
  const text = normalized.replace(/[.!…]+$/u, '')
  const single = commandClause(text, paused)
  if (single) return single

  // A real STT false start is safe to ignore only before an explicit Kazakh end command.
  if (text === finishRepair) return 'clarify'
  if (text.startsWith(finishRepair + ' ') && kazakhFinish.test(text.slice(finishRepair.length + 1))) return 'stop'

  const separator = /[.!…]/u.test(text) ? /[.!…]+/u : /,+/u
  const clauses = text.split(separator).map((clause) => clause.trim()).filter(Boolean)
  if (clauses.length < 2 || clauses.length > 5) return undefined
  const politeRepair = /^(?:ой|кешір|кешірші|извини|простите|ээ|әә)$/u
  let action: VoiceCommand | undefined
  let repairedFinish = false
  let conflict = false
  for (const [index, clause] of clauses.entries()) {
    if (!action && politeRepair.test(clause) && index < clauses.length - 1) continue
    if (!action && clause === finishRepair && kazakhFinish.test(clauses[index + 1] ?? '')) {
      repairedFinish = true
      continue
    }
    const next = commandClause(clause, paused)
    if (!next) return undefined
    if ((action && action !== next) || (repairedFinish && next !== 'stop')) conflict = true
    action = next
  }
  return conflict ? 'clarify' : action
}
