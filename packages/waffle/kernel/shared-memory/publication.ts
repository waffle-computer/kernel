import type { RustCore } from "../core/core.ts"
import { Answer } from "../core/shared-numbers.ts"
import type { HeldPart } from "./exchange/exchange.ts"

/** Who changes the bytes. A file call has already changed the inode in its own step. */
export enum Change {
  File,
  Program,
}

type Core = Pick<RustCore, "kernel" | "whole"> & {
  readonly around: Pick<RustCore["around"], "awaitLock">
}
interface Publish {
  mapping_publish(caller: number, part: number, brings: bigint, program: boolean): number
}

/**
 * A part as long as this Worker has its Busy. Make one for each hold, after the
 * look at the local buffer, with the `brings` that the kernel said under that hold.
 *
 * The first raise for a program also changes the inode. Nobody can read the bytes
 * before Busy is free again, so one new version is enough for the whole hold.
 */
export class Publication implements HeldPart {
  private readonly calls: Publish
  private touchesFile: boolean

  constructor(
    private readonly core: Core,
    private readonly caller: number,
    private readonly part: number,
    readonly buffer: SharedArrayBuffer,
    private last: bigint,
    change: Change,
  ) {
    this.calls = core.kernel as unknown as Publish
    this.touchesFile = change === Change.Program
  }

  get brings(): bigint {
    return this.last
  }

  /**
   * Comes before the first mark and the first byte. When it throws, neither has changed. But an exchange
   * has changed the program's twin by then and can't be made again, so the program has to end.
   */
  raise(): bigint {
    const { calls, caller, part, last, touchesFile } = this
    const publish = () => calls.mapping_publish(caller, part, last, touchesFile)
    let answer = this.core.whole(publish)
    while (answer === Answer.BUSY) {
      // A Worker blocks here and never suspends. The page may not wait, so this throws there.
      this.core.around.awaitLock()
      answer = this.core.whole(publish)
    }
    if (answer !== Answer.DONE) throw new Error(`Could not publish part ${part} (${answer})`)
    this.touchesFile = false
    this.last = last + 1n
    return this.last
  }
}
