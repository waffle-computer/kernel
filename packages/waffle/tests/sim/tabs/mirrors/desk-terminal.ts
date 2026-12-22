import { FakeTerminal } from "../../../fixtures/fake-terminal.js"
import type { DeskWatch } from "./desk-protocol.js"

const decoder = new TextDecoder()

/** A terminal that tells the simulation what it takes, before whoever wrote it hears so. */
export class DeskTerminal extends FakeTerminal {
  private isLocal = false

  constructor(
    private readonly title: string,
    private readonly watch: DeskWatch,
  ) {
    super()
  }

  /** Do `write` as the leading page's own user. */
  locally(write: () => void): void {
    this.isLocal = true
    write()
    this.isLocal = false
  }

  override write(bytes: Uint8Array): number {
    const count = super.write(bytes)
    if (count > 0)
      this.watch.accepted(this.title, decoder.decode(bytes.subarray(0, count)), this.isLocal)
    return count
  }

  override resize(cols: number, rows: number): void {
    super.resize(cols, rows)
    this.watch.resized(this.title, cols, rows)
  }
}
