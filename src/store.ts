import { create } from 'zustand'
import icon from './assets/mansur.svg'

export type Phase = 'offline' | 'boot' | 'dormant' | 'thinking' | 'speaking'

export type OrbitObject = {
  id: string
  src: string
  radius: number
  speed: number
  size: number
  tilt: number
  opacity: number
  phase: number
}

const orbits: OrbitObject[] = [
  { id: 'mansur', src: icon, radius: 0.33, speed: 4, size: 20, tilt: 26, opacity: 0.7, phase: 30 },
  { id: 'core', src: icon, radius: 0.39, speed: -3, size: 13, tilt: -32, opacity: 0.45, phase: 190 },
]

type SceneState = {
  phase: Phase
  setPhase: (phase: Phase) => void
  lite: boolean
  setLite: (lite: boolean) => void
  orbits: OrbitObject[]
}

export const useStore = create<SceneState>((set) => ({
  phase: 'offline',
  setPhase: (phase) => set({ phase }),
  lite: window.localStorage.getItem('mansur.graphics') === 'lite',
  setLite: (lite) => {
    window.localStorage.setItem('mansur.graphics', lite ? 'lite' : 'full')
    set({ lite })
  },
  orbits,
}))

export const phaseColor: Record<Phase, string> = {
  offline: '#4a818c',
  boot: '#6bedff',
  dormant: '#40e2ff',
  thinking: '#ffcc79',
  speaking: '#9baeff',
}
