/**
 * The calls that can wait, for programs that are JavaScript. Each is made once, as the kernel's own methods are, and whoever
 * asks waits and makes it again. Real programs have the part beside them for this, see `bridge/`.
 */
import { BLOCK } from "../abi/calls.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { Errno, WOULD_BLOCK } from "../combined/kernel/layout.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { NOT_HERE, type RustCore } from "./core.ts"

const LONG = 8
const EVENTS_SHIFT = 8
/** What `read` answers for a file, see `kernel/src/reads.rs`. */
const IS_FILE = WOULD_BLOCK - 1
const PLACE_BITS = 32
enum How { NoWait = 1, Keep = 2 }
type Moved = readonly [answer: number, at: number, first: number, ring: number]
interface Exports {
  read(caller: number, fd: number, bytes: number): Moved
  write(caller: number, fd: number, bytes: number): Moved
  read_end(caller: number, fd: number, count: number): void
  read_file(caller: number, fd: number, bytes: number): Moved
  file_part(caller: number, fd: number, done: number): bigint
  file_end(caller: number, fd: number, seen: number, count: number): number
  file_over(caller: number): void
  write_end(caller: number, fd: number, count: number): void
  take_long(from: number): bigint
  store_long(to: number, value: bigint): void
  store_part(to: number, bytes: number, value: bigint): void
  pipe(caller: number, flags: number): number
  wait(caller: number, which: number, id: number, how: number): readonly [answer: number, pid: number, status: number]
}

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
    if (answer === NOT_HERE) return undefined
    this.taken++
    if (answer !== WOULD_BLOCK) return answer
    this.kernel.parkedAt = seen
    return BLOCK
  }
  /** Those whose read has asked the disk. */
  private readonly asking = new Set<number>()
  private readFile(slot: number, fd: number, into: Uint8Array): number | undefined {
    const { core, exports } = this
    const caller = core.caller(slot)
    for (;;) {
      const [count, seen] = exports.read_file(caller, fd, into.length)
      if (count === WOULD_BLOCK) this.asking.add(slot)
      else if (count <= 0 || this.copied(caller, fd, seen, into.subarray(0, count))) {
        if (this.asking.delete(slot)) exports.file_over(caller)
        return this.said(count, 0)
      }
      if (count === WOULD_BLOCK) return this.said(count, seen)
    }
  }
  /** False when the file has changed meanwhile. */
  private copied(caller: number, fd: number, seen: number, into: Uint8Array): boolean {
    const { exports } = this
    for (let done = 0; done < into.length; ) {
      const part = exports.file_part(caller, fd, done)
      const [from, there] = [Number(BigInt.asUintN(PLACE_BITS, part)), Number(part >> BigInt(PLACE_BITS))]
      const length = Math.min(there, into.length - done)
      if (from === 0) into.fill(0, done, done + length)
      else for (const [at, to, bytes] of runs(length, from, length, 0)) this.take(at, into, done + to, bytes)
      done += length
    }
    return exports.file_end(caller, fd, seen, into.length) !== 0
  }
  private take(from: number, into: Uint8Array, to: number, length: number): void {
    const value = this.exports.take_long(from)
    for (let i = 0; i < length; i++) into[to + i] = Number((value >> BigInt(i * LONG)) & 0xffn)
  }
  private read(slot: number, fd: number, into: Uint8Array): number | undefined {
    if (into.length === 0) return undefined
    const { core, exports } = this
    const [count, at, first, ring] = exports.read(core.caller(slot), fd, into.length)
    if (count === IS_FILE) return this.readFile(slot, fd, into)
    if (count <= 0) return this.said(count, at)
    for (const [from, to, length] of runs(count, at, first, ring)) this.take(from, into, to, length)
    exports.read_end(core.caller(slot), fd, count)
    return this.said(count, 0)
  }
  private write(slot: number, fd: number, from: Uint8Array): number | undefined {
    if (from.length === 0) return undefined
    const { core, exports } = this
    const [count, at, first, ring] = exports.write(core.caller(slot), fd, from.length)
    if (count <= 0) return this.said(count, at)
    for (const [to, start, length] of runs(count, at, first, ring)) {
      let value = 0n
      for (let i = 0; i < length; i++) value |= BigInt(from[start + i]!) << BigInt(i * LONG)
      if (length === LONG) exports.store_long(to, value)
      else exports.store_part(to, length, value)
    }
    exports.write_end(core.caller(slot), fd, count)
    return this.said(count, 0)
  }
  private pipe(slot: number, flags: number): number | undefined {
    return this.said(this.exports.pipe(this.core.caller(slot), flags), 0)
  }
  private wait(slot: number, which: number, id: number, how: number, out: Int32Array): number | undefined {
    const [answer, pid, status] = this.exports.wait(this.core.caller(slot), which, id, how)
    if (answer === 0) out.set([pid, status])
    return this.said(answer, pid)
  }
}
/** Up to eight bytes each: where in the ring, where in the program's bytes, and how many. */
function* runs(count: number, at: number, first: number, ring: number): Generator<readonly [ring: number, own: number, length: number]> {
  for (let done = 0; done < count; ) {
    const end = done < first ? Math.min(first, count) : count
    const length = Math.min(LONG, end - done)
    yield [done < first ? at + done : ring + done - first, done, length]
    done += length
  }
}
