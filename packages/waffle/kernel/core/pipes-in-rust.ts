/**
 * The bytes of the page's pipes and connections. Each call answers as those of a program do: a number from 0 on, `BLOCK` when it
 * would have to wait, or a negative errno. And `undefined` while the page has no core, with nothing changed.
 *
 * The page makes these calls without the module that is beside every program, which would copy the bytes once more. All steps of a
 * call come without a pause. So its descriptor stays the same meanwhile, and nobody has to keep the open file.
 */
import { PIPE_BUF } from "../tables/layout.ts"
import { unlessTaken } from "../tables/lock.ts"
import type { RustCore } from "./core.ts"
import { notDone } from "./host-calls.ts"
import type { PageCore } from "./page.ts"
import { Answer, Shown, Step } from "./shared-numbers.ts"

/** The `place` of a write that has none of its own. */
const NO_PLACE = -1
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/**
 * What the module offers for it. `how` has the bits of `Step`. A step has its answer in the upper half, as that of any call is, and
 * in the lower one it says how many bytes it has moved.
 */
interface Moves {
  read(caller: number, fd: number, bytes: number, how: number): bigint
  write(caller: number, fd: number, place: number, bytes: number, how: number): bigint
  finish_read(caller: number, fd: number, tail: number, bytes: number, how: number): number
}
const movesOf = (rust: RustCore): Moves => rust.kernel as unknown as Moves

export class PipesInRust {
  /** What a step has answered: how many bytes, and above that the answer. */
  private readonly said = new BigInt64Array(1)
  private readonly saidWords = new Int32Array(this.said.buffer)

  constructor(
    private readonly core: Pick<PageCore, "ready" | "view" | "bytes">,
    /** The process that has the descriptors. */
    private readonly slot: number,
  ) {}

  /**
   * What is there, at most so many bytes. Or 0 when nobody can write any more. `how` has bits of `Step`: with `LATE` it answers
   * `EAGAIN` in place of `BLOCK`, and nobody wakes the process.
   */
  read(fd: number, most: number, how = 0): Uint8Array<ArrayBuffer> | number | undefined {
    return this.whole((rust) => this.readFrom(rust, fd, most, how | Step.IN_PLACE))
  }
  /** A call that is cut off gives the lock back. */
  private whole<T>(call: (rust: RustCore) => T): T | undefined {
    const { ready } = this.core
    return ready?.whole(() => call(ready))
  }
  private readFrom(
    rust: RustCore,
    fd: number,
    most: number,
    how: number,
  ): Uint8Array<ArrayBuffer> | number {
    const { stage } = rust
    const moves = movesOf(rust)
    const caller = rust.caller(this.slot)
    let count: number
    do count = this.cameTo(rust, "read", moves.read(caller, fd, most, how))
    while (count === Answer.BUSY)
    if (count <= 0) return count
    if (count <= stage.length) return stage.slice(0, count)
    const tail = this.shown(stage, Shown.TAIL)
    const bytes = this.copied(stage, count)
    // Somebody else has read them when they are gone by now. Then one step brings what is there, and needs no second look.
    return this.finish(rust, fd, tail, count, how)
      ? bytes
      : this.readFrom(rust, fd, stage.length, how)
  }
  private shown(stage: Uint8Array, which: number): number {
    return this.core.view.getUint32(stage.byteOffset + which * WORD_BYTES, true)
  }
  /** Copies what a long read has shown. Nobody has the lock meanwhile. */
  copied(stage: Uint8Array, count: number): Uint8Array<ArrayBuffer> {
    const all = this.core.bytes
    const first = this.shown(stage, Shown.FIRST)
    const firstBytes = this.shown(stage, Shown.FIRST_BYTES)
    if (firstBytes === count) return all.slice(first, first + count)
    const rest = this.shown(stage, Shown.REST)
    const bytes = new Uint8Array(count)
    bytes.set(all.subarray(first, first + firstBytes))
    bytes.set(all.subarray(rest, rest + count - firstBytes), firstBytes)
    return bytes
  }
  /** Takes away what was copied. False when somebody else has read there meanwhile. */
  private finish(rust: RustCore, fd: number, tail: number, count: number, how: number): boolean {
    const caller = rust.caller(this.slot)
    for (;;) {
      const answer = movesOf(rust).finish_read(caller, fd, tail, count, how)
      if (answer !== Answer.BUSY) return answer > 0
      rust.around.awaitLock()
    }
  }

  /** How many of these bytes found room. When the other side of a connection is closed, all of them are lost, and the next write says so. */
  write(fd: number, from: Uint8Array): number | undefined {
    return this.whole((rust) => this.writeTo(rust, fd, from))
  }
  private writeTo(rust: RustCore, fd: number, from: Uint8Array): number {
    const most = rust.stage.length
    const first = this.writeStep(rust, fd, from, 0)
    if (first !== most) return first
    let done = first
    // What has gone counts, whatever the next step says, also when somebody else has the lock by then.
    unlessTaken(() => {
      for (let count = most; count === most && done < from.length; done += count)
        count = Math.max(0, this.writeStep(rust, fd, from, done))
    })
    return done
  }
  /** Writes what `from` has from `at` on, as much as one step takes and as there is room for. */
  writeStep(rust: RustCore, fd: number, from: Uint8Array, at: number): number {
    const { stage } = rust
    const left = from.length - at
    // The page can have sent the buffer away. Then nothing is left of it, and `subarray` would throw.
    if (left > 0)
      stage.set(from.length <= stage.length ? from : from.subarray(at, at + stage.length))
    const how = (from.length > PIPE_BUF ? 0 : Step.WHOLE) | (at > 0 ? Step.LATER : 0)
    const moves = movesOf(rust)
    const caller = rust.caller(this.slot)
    let count: number
    do count = this.cameTo(rust, "write", moves.write(caller, fd, NO_PLACE, left, how))
    while (count === Answer.BUSY)
    return count
  }
  /** What a step says: how many bytes, or its answer when it has moved none. After `BUSY` the lock is free, and the step has to be made again. */
  private cameTo(rust: RustCore, name: string, reply: bigint): number {
    const { said, saidWords } = this
    said[0] = reply
    const answer = saidWords[1]!
    if (answer === Answer.DONE) return saidWords[0]!
    if (answer === Answer.NOT_HERE) throw notDone(name)
    if (answer === Answer.BUSY) rust.around.awaitLock()
    return answer
  }
}
