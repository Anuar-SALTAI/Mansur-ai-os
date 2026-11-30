import { useEffect, useRef, useState } from 'react'
import type { Locale } from '../../shared/protocol'

interface Recognizer {
  lang: string
  start(): void
  stop(): void
  abort(): void
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognizer
  webkitSpeechRecognition?: new () => Recognizer
}
const labels = {
  kk: {
    mic: 'Диктовканы бастау', stop: 'Диктовканы аяқтау', read: 'Жауапты тыңдау', quiet: 'Оқуды тоқтату',
    notice: 'Диктовканы қосқанда браузер дыбысты тану қызметіне жіберуі мүмкін. Мәтінді жіберер алдында тексеріңіз.',
    unavailable: 'Бұл браузер диктовканы қолдамайды.', noVoice: 'Бұл тілге жергілікті дауыс табылмады.',
    denied: 'Микрофонға рұқсат берілмеді.', failed: 'Сөйлеуді тану мүмкін болмады.', playback: 'Жауапты дыбыстау мүмкін болмады.',
  },
  ru: {
    mic: 'Начать диктовку', stop: 'Завершить диктовку', read: 'Прослушать ответ', quiet: 'Остановить чтение',
    notice: 'При включении диктовки браузер может передать звук службе распознавания. Проверьте текст перед отправкой.',
    unavailable: 'Этот браузер не поддерживает диктовку.', noVoice: 'Локальный голос для этого языка не найден.',
    denied: 'Доступ к микрофону запрещён.', failed: 'Не удалось распознать речь.', playback: 'Не удалось озвучить ответ.',
  },
}

export function VoiceControls({ locale, reply, append }: {
  locale: Locale
  reply?: string
  append: (text: string) => void
}) {
  const t = labels[locale]
  const lang = locale === 'kk' ? 'kk-KZ' : 'ru-RU'
  const browser = window as SpeechWindow
  const Recognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
  const synth = window.speechSynthesis
  const mic = useRef<Recognizer | null>(null)
  const utterance = useRef<SpeechSynthesisUtterance | null>(null)
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    synth?.getVoices()
    return () => {
      const current = mic.current
      mic.current = null
      current?.abort()
      if (utterance.current) {
        utterance.current = null
        synth?.cancel()
      }
    }
  }, [synth])

  function dictate() {
    if (mic.current) {
      mic.current.stop()
      return
    }
    if (!Recognition) return
    const current = new Recognition()
    mic.current = current
    current.lang = lang
    current.onresult = (event) => {
      if (mic.current !== current) return
      const text = event.results[0]?.[0]?.transcript.trim()
      if (text) append(text)
    }
    current.onerror = (event) => {
      if (mic.current === current) setMessage(event.error === 'not-allowed' ? t.denied : t.failed)
    }
    current.onend = () => {
      if (mic.current !== current) return
      mic.current = null
      setListening(false)
    }
    setMessage('')
    try {
      current.start()
      setListening(true)
    } catch {
      mic.current = null
      setMessage(t.failed)
    }
  }

  function read() {
    if (utterance.current) {
      utterance.current = null
      synth.cancel()
      setSpeaking(false)
      return
    }
    if (!reply || !synth) return
    const voices = synth.getVoices().filter((v) => v.localService)
    const voice = voices.find((v) => v.lang.toLowerCase() === lang.toLowerCase())
      ?? voices.find((v) => v.lang.split(/[-_]/)[0].toLowerCase() === locale)
    if (!voice) return setMessage(t.noVoice)
    const item = new SpeechSynthesisUtterance(reply)
    item.voice = voice
    item.lang = lang
    const finish = (event: Event) => {
      if (utterance.current !== item) return
      utterance.current = null
      setSpeaking(false)
      if (event.type === 'error') setMessage(t.playback)
    }
    item.onend = finish
    item.onerror = finish
    utterance.current = item
    setMessage('')
    setSpeaking(true)
    synth.speak(item)
  }

  return <div className="mansur-voice">
    <small>{Recognition ? t.notice : t.unavailable}</small>
    <div>
      <button type="button" className="bl-btn" disabled={!Recognition || speaking} aria-pressed={listening}
        onClick={dictate}>{listening ? t.stop : t.mic}</button>
      <button type="button" className="bl-btn" disabled={!reply || listening || !synth} aria-pressed={speaking}
        onClick={read}>{speaking ? t.quiet : t.read}</button>
    </div>
    {message && <small role="status">{message}</small>}
  </div>
}
