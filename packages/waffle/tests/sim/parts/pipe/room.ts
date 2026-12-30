/**
 * A pipe has a block of its own, or only its small ring, and says how many bytes it has room for. When that is too much, a write goes
 * on over the end of its ring and into the one of the next pipe.
 */
import { BLOCK_BYTES, NONE, SMALL_PIPE_BYTES } from "../../../../kernel/tables/layout.ts"
import { Seen } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { Saw } from "./plan.ts"

export class Room {
  private block: number = NONE
  private bytes: number = SMALL_PIPE_BYTES
  private isUsed = true
  constructor(
    private readonly rules: Rules,
    private readonly property: string,
  ) {}
  /** The two words change one after the other. So they have to fit whenever somebody gives the lock back. */
  hear({ actor, kind, b, step }: Note): void {
    if (kind === Saw.BLOCK) this.block = b
    if (kind === Saw.BYTES) this.bytes = b
    if (kind === Saw.STATE) this.isUsed = b !== 0
    if (kind === Seen.LOCK && b === 0 && this.isUsed) this.look(actor, step)
  }
  private look(actor: number, step: number): void {
    const { block, bytes } = this
    const has = block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES
    this.rules.always(
      this.property,
      bytes === has,
      "a pipe says that it has more or less room than it has",
      `it says ${bytes} of ${has} bytes when actor ${actor} gives the lock back at step ${step}`,
    )
  }
}
