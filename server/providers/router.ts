import { MOCK_MODEL, type ModelOption } from '../../shared/protocol.ts'
import type { MeteredProvider, ModelProvider } from './model.ts'

export type CloudRoute = { id: string; provider: 'openai'; client: MeteredProvider | null }
type LocalRoute = { id: typeof MOCK_MODEL; provider: 'mock'; client: ModelProvider }

export class ModelRouter {
  readonly #routes: Map<string, LocalRoute | CloudRoute>

  constructor(mock: ModelProvider, cloud: readonly CloudRoute[] = []) {
    this.#routes = new Map([[MOCK_MODEL, { id: MOCK_MODEL, provider: 'mock', client: mock }]])
    for (const route of cloud) {
      if (this.#routes.has(route.id)) throw new Error('duplicate_model')
      this.#routes.set(route.id, route)
    }
  }

  get(id: string) {
    return this.#routes.get(id)
  }

  options(): ModelOption[] {
    return Array.from(this.#routes.values(), ({ id, provider, client }) => ({ id, provider, available: client !== null }))
  }
}
