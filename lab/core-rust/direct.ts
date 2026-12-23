/**
 * The calls that can wait, for programs that are JavaScript. Each is made once, as the kernel's own methods are, and whoever
 * asks waits and makes it again. Real programs have the part beside them for this, see `bridge/`.
 */
import { BLOCK } from "../abi/calls.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { Errno, PIPE_BUF } from "../combined/kernel/layout.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { AREA } from "../../packages/waffle/kernel/core/area.ts"
import type { RustCore } from "../../packages/waffle/kernel/core/core.ts"
import { Answer, Step } from "../../packages/waffle/kernel/core/shared-numbers.ts"

const LONG = 8
const EVENTS_SHIFT = 8
const VALUE_BITS = 32
enum How { NoWait = 1, Keep = 2 }
interface Exports {
  read(caller: number, fd: number, bytes: number, how: number): bigint
  write(caller: number, fd: number, bytes: number, how: number): bigint
  file_over(caller: number): void
  put_long(caller: number, offset: number, value: bigint): void
  take_long(caller: number, offset: number): bigint
  pipe(caller: number, flags: number): number
  wait(caller: number, which: number, id: number, how: number): readonly [answer: number, pid: number, status: number]
}
/** What `Reply` in Rust has: an answer, and a number that comes with it. */
const replyOf = (packed: bigint): readonly [answer: number, value: number] => [Number(packed >> BigInt(VALUE_BITS)), Number(BigInt.asUintN(VALUE_BITS, packed))]

/** `settle` runs whenever the module has returned. How often Rust did it is in `taken`. */
export class Direct {
  taken = 0
  private readonly exports: Exports
  constructor(private readonly core: RustCore, private readonly kernel: Kernel, private readonly settle: () => void = () => {}) {
    this.exports = core.kernel as unknown as Exports
  }
  /** From now on these calls come here first. */
  putBefore(calls: CombinedCalls): void {
    const [read, write, pipe] = [calls.read.bind(calls), calls.write.bind(calls), calls.pipe.bind(calls)]
    calls.read = (p, fd, into) => this.read(p.slot, fd, into) ?? read(p, fd, into)
    calls.write = (p, fd, from, goesOn) => {
      const answer = this.write(p.slot, fd, from)
      return answer === -Errno.PIPE ? calls.brokenPipe(p) : answer ?? write(p, fd, from, goesOn)
    }
    calls.pipe = (p, flags) => this.pipe(p.slot, flags) ?? pipe(p, flags)
    this.waitFirst()
  }
  /** Only the one that a kernel without files has too. */
  waitFirst(): void {
    const { kernel } = this
    const wait = kernel.wait.bind(kernel)
    kernel.wait = (slot, which, id, hang, out, keep = false, events = 1) => this.wait(slot, which, id, (hang ? 0 : How.NoWait) | (keep ? How.Keep : 0) | (events << EVENTS_SHIFT), out) ?? wait(slot, which, id, hang, out, keep, events)
  }
  /** Undefined when TypeScript has to do it. */
  private said(answer: number, seen: number): number | undefined {
    this.settle()
    if (answer === Answer.NOT_HERE) return undefined
    this.taken++
    if (answer !== Answer.NOT_YET && answer !== Answer.FROM_DISK) return answer
    this.kernel.parkedAt = seen
    return BLOCK
  }
  /** Makes a call again until it has got the lock. */
  private onceFree<T>(call: () => T, answerOf: (result: T) => number): T {
    for (;;) {
      const result = call()
      if (answerOf(result) !== Answer.BUSY) return result
      this.core.waitForLock()
    }
  }
  private step(call: () => bigint): readonly [answer: number, value: number] {
    return replyOf(this.onceFree(call, (packed) => replyOf(packed)[0]))
  }
  /** Those whose read has asked the disk. */
  private readonly asking = new Set<number>()
  private read(slot: number, fd: number, into: Uint8Array): number | undefined {
    if (into.length === 0) return undefined
    const { core, exports } = this
    const caller = core.caller(slot)
    let done = 0
    for (;;) {
      const wanted = into.length - done
      const [answer, value] = this.step(() => exports.read(caller, fd, wanted, done > 0 ? Step.LATER : 0))
      if (answer === Answer.FROM_DISK) this.asking.add(slot)
      else if (this.asking.delete(slot)) exports.file_over(caller)
      if (answer !== Answer.DONE) return done > 0 ? this.said(done, 0) : this.said(answer, value)
      for (let at = 0; at < value; at += LONG) this.take(caller, at, into.subarray(done + at, done + Math.min(at + LONG, value)))
      done += value
      if (value < Math.min(wanted, AREA.STAGE_BYTES) || done === into.length) return this.said(done, 0)
    }
  }
  private take(caller: number, offset: number, into: Uint8Array): void {
    const value = this.exports.take_long(caller, offset)
    for (let i = 0; i < into.length; i++) into[i] = Number((value >> BigInt(i * LONG)) & 0xffn)
  }
  private write(slot: number, fd: number, from: Uint8Array): number | undefined {
    if (from.length === 0) return undefined
    const { core, exports } = this
    const caller = core.caller(slot)
    let done = 0
    for (;;) {
      const bytes = from.subarray(done, done + AREA.STAGE_BYTES)
      for (let at = 0; at < bytes.length; at += LONG) this.put(caller, at, bytes.subarray(at, at + LONG))
      const how = (done > 0 ? Step.LATER : 0) | (from.length <= PIPE_BUF ? Step.WHOLE : 0)
      const [answer, value] = this.step(() => exports.write(caller, fd, bytes.length, how))
      if (answer !== Answer.DONE) return done > 0 ? this.said(done, 0) : this.said(answer, value)
      done += value
      if (value < bytes.length || done === from.length) return this.said(done, 0)
    }
  }
  private put(caller: number, offset: number, bytes: Uint8Array): void {
    let value = 0n
    for (let i = 0; i < bytes.length; i++) value |= BigInt(bytes[i]!) << BigInt(i * LONG)
    this.exports.put_long(caller, offset, value)
  }
  private pipe(slot: number, flags: number): number | undefined {
    return this.said(this.onceFree(() => this.exports.pipe(this.core.caller(slot), flags), (answer) => answer), 0)
  }
  private wait(slot: number, which: number, id: number, how: number, out: Int32Array): number | undefined {
    const [answer, pid, status] = this.onceFree(() => this.exports.wait(this.core.caller(slot), which, id, how), ([said]) => said)
    if (answer === 0) out.set([pid, status])
    return this.said(answer, pid)
  }
}
