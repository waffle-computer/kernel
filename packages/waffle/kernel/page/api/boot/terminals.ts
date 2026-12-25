/** The terminals of a booted system. They go on until it is over, also while its runtime ends. */
import type { Size } from "../../own/terminals.ts"
import type { BootedTerminal, BootedTerminalReady } from "../../types/terminals.ts"
import type { Page } from "../page.ts"
import { HeldTerminal } from "../terminals/held.ts"

export interface OpenedTerminal {
  readonly held: HeldTerminal
  readonly handle: BootedTerminal
}

export class BootedTerminals {
  private readonly open = new Set<HeldTerminal>()
  /** How many have been made. The kernel uses their places again, and this tells which use it is. */
  private generation = 0

  constructor(private readonly page: Page) {}

  add(size: Size): OpenedTerminal {
    const { open } = this
    const held = new HeldTerminal(this.page, size, { isOver: (held) => void open.delete(held) })
    open.add(held)
    const ready = this.readyOf(held)
    // Not everybody asks for it.
    ready.catch(() => {})
    const closeAndDrain = (): Promise<void> => held.drain()
    return { held, handle: Object.freeze({ ...held.handle, ready, closeAndDrain }) }
  }
  private async readyOf(held: HeldTerminal): Promise<BootedTerminalReady> {
    const screen = await held.opened
    if (!screen) held.mustGoOn()
    this.generation++
    return { slavePath: `/dev/pts/${screen!.terminal}`, generation: this.generation }
  }
  /** Ends them all. Each is tried, and then the first failure is thrown. */
  async drain(): Promise<void> {
    const ends = await Promise.allSettled(Array.from(this.open, (held) => held.drain()))
    const failed = ends.find((end) => end.status === "rejected")
    if (failed) throw failed.reason
  }
}
