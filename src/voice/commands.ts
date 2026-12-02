export type VoiceCommand = 'stop' | 'replay' | 'louder' | 'quieter' | 'faster' | 'slower'

const phrases = new Map<string, VoiceCommand>([
  ['мансұр диалогті аяқта', 'stop'],
  ['мансур заверши диалог', 'stop'],
  ['қайта айтшы', 'replay'],
  ['повтори ответ', 'replay'],
  ['мансұр дауысты көтер', 'louder'],
  ['мансұр дауысты бәсеңдет', 'quieter'],
  ['мансұр жылдамырақ сөйле', 'faster'],
  ['мансұр баяуырақ сөйле', 'slower'],
  ['мансур говори громче', 'louder'],
  ['мансур говори тише', 'quieter'],
  ['мансур говори быстрее', 'faster'],
  ['мансур говори медленнее', 'slower'],
])

export function voiceCommand(transcript: string): VoiceCommand | undefined {
  if (transcript.length > 128) return undefined
  const phrase = transcript.normalize('NFC').trim().toLowerCase()
    .replace(/[.!]+$/u, '').replace(/^(мансұр|мансур), */u, '$1 ').replace(/[ \t]+/gu, ' ')
  return phrases.get(phrase)
}
