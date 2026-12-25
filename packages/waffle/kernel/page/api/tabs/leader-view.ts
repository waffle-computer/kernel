/** What a tab sees of the runtime that another tab has. */
import { tell } from "../../own/callbacks.ts"
import type { JsonValue, RuntimeView } from "../../types/tabs.ts"
import type { Published } from "./messages.ts"

export class LeaderView implements RuntimeView {
  readonly terminals = []
  readonly surfaces = []
  onTerminalsChange: RuntimeView["onTerminalsChange"]
  onStateChange: RuntimeView["onStateChange"]
  private published: Published | undefined
  private isOver = false

  constructor(readonly leaderId: string) {}
  get state(): JsonValue | undefined {
    return this.published?.state
  }
  /** The leader says the same again whenever a tab asks. */
  hear(published: Published | undefined): void {
    if (this.isOver || published?.count === this.published?.count) return
    this.published = published
    if (published && this.onStateChange) tell(this.onStateChange, published.state)
  }
  disconnect(): void {
    this.isOver = true
  }
}
