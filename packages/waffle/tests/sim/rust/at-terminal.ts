/**
 * The calls of a program at its terminal, on the kernel's core in Rust. A signal may stop or end that program between two tries of a
 * call, and it looks for that by itself. So these don't sleep, as those of `ProgramInRust` do: each makes one try.
 */
import type { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { Answer, NEEDS_MORE, Step } from "../../../kernel/core/shared-numbers.ts"
import { ofShared } from "../../../store/clock.ts"
import { Access, PIPE_BUF, WOULD_BLOCK } from "../../../kernel/tables/layout.ts"
import type { Ioctl } from "../../../kernel/tables/termios.ts"
import type { Got, TerminalCalls } from "../parts/terminal/calls.ts"
import { AT_POSITION, type ProgramExports } from "./program.ts"

interface TerminalExports extends Pick<ProgramExports, "read" | "write"> {
  /** What the program tells is on the stage. `argument` says so, or is a number that goes with the request. */
  set_terminal(caller: number, fd: number, asked: Ioctl, argument: number, how: number): bigint
  /** The questions are on the stage, see `Question` in `crates/kernel/abi`. */
  poll(caller: number, count: number, how: number): bigint
  /** When a call has to be made again that was told `LOOK_AT`. */
  look_at(caller: number): number
}
/** From this bit on, a question of `poll` says what is wanted. Below it is the number of the file. */
const WANT_SHIFT = 32
const IS_ON_THE_STAGE = 1

export class AtTerminalInRust implements TerminalCalls {
  until = Infinity
  private readonly core: HostCalls
  private readonly calls: TerminalExports
  private readonly stage: Uint8Array
  /** What the next try says about itself, in the bits of `Step`. */
  private how = 0
  /** The thread may still have the open file of its call, or its turn at the terminal. */
  private isKept = false
  constructor(
    private readonly kernel: WorkerInRust,
    private readonly slot: number,
    private readonly fd: number,
    private readonly again: () => void,
  ) {
    this.core = kernel.changes
    this.calls = this.core.kernel as unknown as TerminalExports
    this.stage = this.core.stage
  }
  private get caller(): number {
    return this.core.caller(this.slot)
  }
  begin(bytes = 0): void {
    this.until = Infinity
    this.isKept = bytes > PIPE_BUF
    this.how = this.isKept ? Step.MORE : Step.WHOLE
  }
  end(): void {
    if (this.isKept) this.core.releaseFiles(this.slot)
    this.isKept = false
  }
  /** One try. Only for the lock it waits here, and `again` hears of that. */
  private attempt(call: (how: number) => bigint, again = this.again): number {
    const { kernel, calls } = this
    for (;;) {
      const reply = call(this.how)
      const answer = answerOf(reply)
      if (answer === Answer.DONE) return valueOf(reply)
      if (answer === Answer.BUSY) {
        kernel.awaitLock()
        again()
        continue
      }
      const looksAgain = answer === Answer.LOOK_AT
      if (answer !== Answer.NOT_YET && !looksAgain) return answer
      kernel.parkedAt = valueOf(reply) | 0
      this.until = looksAgain ? ofShared(calls.look_at(this.caller)) : Infinity
      this.how |= Step.AGAIN
      this.isKept = true
      return WOULD_BLOCK
    }
  }
  /** The call has moved some bytes, and its next try goes on behind them. */
  private goesOn(): void {
    this.how |= Step.LATER
    this.isKept = true
  }

  /** The part beside a program puts the pieces of a `writev` together. So the core hears nothing of them. */
  write(bytes: Uint8Array, done: number): number {
    const { calls, caller, stage, fd } = this
    const staged = bytes.subarray(done, done + stage.length)
    const count = this.attempt((how) => {
      stage.set(staged)
      return calls.write(caller, fd, AT_POSITION, bytes.length - done, how)
    })
    if (count > 0) this.goesOn()
    return count
  }
  read(into: Uint8Array): Got {
    const { calls, caller, stage, fd } = this
    const came = this.attempt((how) => calls.read(caller, fd, into.length, how))
    if (came < 0) return { count: came, goesOn: false }
    const [count, goesOn] = [came & ~NEEDS_MORE, (came & NEEDS_MORE) !== 0]
    into.set(stage.subarray(0, count))
    if (goesOn) this.goesOn()
    return { count, goesOn }
  }
  ask(asked: Ioctl, told: Int32Array | undefined, argument: number): number {
    const { calls, caller, stage, fd } = this
    const bytes = told && new Uint8Array(told.buffer, told.byteOffset, told.byteLength)
    return this.attempt((how) => {
      if (bytes) stage.set(bytes)
      return calls.set_terminal(caller, fd, asked, bytes ? IS_ON_THE_STAGE : argument, how)
    })
  }
  pollRoom(): number {
    const { calls, caller, stage, fd } = this
    const question = BigInt(fd) | (BigInt(Access.Write) << BigInt(WANT_SHIFT))
    const bytes = new Uint8Array(BigUint64Array.of(question).buffer)
    const look = (how: number): bigint => {
      stage.set(bytes)
      return calls.poll(caller, 1, how)
    }
    // Nobody is told of a look for room, as it changes nothing. So nobody hears that it is made again either.
    return this.attempt(look, () => {})
  }
}
