import { EINTR, EIO } from "../../../core/control/errno.js"
import { BrokenPromise } from "./promises.ts"
import { TerminalCheck, TerminalWitness } from "./terminal-checks.ts"
import {
  byteOf,
  isMaster,
  MASTERS,
  NewsKind,
  SLAVES,
  VTIME_MS,
  type Mode,
  type News,
  type Unread,
} from "./terminal-plan.ts"

/** A timer may fire a little after its time. */
const LATE_MS = 10
/** Any buffer of a terminal holds so much. */
const CERTAIN_BYTES = 4096
/** Two ways to add up the same time can differ by less than this. */
const ROUNDING_MS = 0.01

interface Call {
  readonly id: number
  /** What a write offers. A read has none. */
  readonly bytes: Uint8Array | undefined
  readonly size: number
  readonly since: number
  /** When the process last went on after a stop. That may start the time of its read again. */
  resumed: number
  /** The process handled a signal while it waited. */
  interrupted: boolean
}

interface Process {
  readonly who: number
  readonly isMaster: boolean
  call?: Call
  /** How much of what it writes was taken so far. */
  written: number
  stopped: boolean
  ended: boolean
}

/** The bytes on their way from one side to the other. */
class Stream {
  private readonly bytes: number[] = []
  private taken = 0
  lastArrival = 0

  get pending(): number {
    return this.bytes.length - this.taken
  }

  add(bytes: Uint8Array, at: number): void {
    for (const byte of bytes) this.bytes.push(byte)
    this.lastArrival = at
  }

  /** False when these are not the next bytes. */
  take(bytes: Uint8Array): boolean {
    const { taken } = this
    this.taken += bytes.length
    return this.pending >= 0 && bytes.every((byte, index) => byte === this.bytes[taken + index])
  }

  clear(): void {
    this.taken = this.bytes.length
  }
}

function isSeen({ pending }: Stream, unread: number): boolean {
  return pending <= CERTAIN_BYTES ? unread === pending : unread <= pending
}

type Answer = Extract<News, { readonly kind: typeof NewsKind.ANSWER }>

/** Knows what each call at a raw terminal has to answer, from the calls and answers before it. */
export class TerminalModel {
  private readonly processes: readonly Process[] = Array.from(
    { length: MASTERS + SLAVES },
    (_, who) => ({ who, isMaster: isMaster(who), written: 0, stopped: false, ended: false }),
  )
  /** From the masters to the slaves, and back. */
  private readonly input = new Stream()
  private readonly output = new Stream()
  private calls = 0
  private disposed = false

  constructor(
    private readonly mode: Mode,
    private readonly witness: (witness: TerminalWitness) => void,
  ) {}

  hasEnded(who: number): boolean {
    return this.processes[who]!.ended
  }

  isStopped(who: number): boolean {
    return this.processes[who]!.stopped
  }

  isWaiting(who: number): boolean {
    return this.processes[who]!.call !== undefined
  }

  /** The number of the next call. */
  get nextCall(): number {
    return this.calls
  }

  /** The next `length` bytes that the process writes. */
  bytesOf(who: number, length: number): Uint8Array {
    const { written } = this.processes[who]!
    return Uint8Array.from({ length }, (_, index) => byteOf(who, written + index))
  }

  /** The process calls, with `bytes` to write or to read up to `size`. */
  begin(who: number, size: number, bytes: Uint8Array | undefined, since: number): void {
    const process = this.processes[who]!
    process.call = { id: this.calls, bytes, size, since, resumed: since, interrupted: false }
    this.calls += 1
  }

  stop(who: number): void {
    this.processes[who]!.stopped = true
  }

  resume(who: number, handled: boolean, now: number): void {
    const process = this.processes[who]!
    process.stopped = false
    if (!process.call) return
    process.call.resumed = now
    if (handled) process.call.interrupted = true
  }

  leave(who: number): void {
    const process = this.processes[who]!
    process.ended = true
    process.call = undefined
  }

  dispose(): void {
    this.disposed = true
  }

  hear(news: readonly News[]): void {
    for (const item of news) {
      if (item.kind === NewsKind.ANSWER) this.answered(item)
      else this.withdrawn(item)
    }
  }

  /** What still waits after a turn has to have a reason to. */
  endTurn(now: number, unread: Unread | undefined): void {
    // Whoever waited when the last master left got what was there. The rest is gone.
    if (this.isDeserted(true)) this.input.clear()
    else if (unread) this.checkUnread(unread)
    for (const process of this.processes) this.checkWait(process, now)
  }

  /** A poll sees every byte that was written and not read yet, unless there are very many. */
  private checkUnread({ input, output }: Unread): void {
    const isInputSeen = this.isDeserted(false) || isSeen(this.input, input)
    if (isInputSeen && isSeen(this.output, output)) return
    throw new BrokenPromise(
      TerminalCheck.DATA,
      "the terminal holds other bytes than were written",
      `${input} and ${output}, not ${this.input.pending} and ${this.output.pending}`,
    )
  }

  private withdrawn({ who, call }: News): void {
    const process = this.processes[who]!
    if (process.call?.id === call) process.call = undefined
  }

  private answered(answer: Answer): void {
    const process = this.processes[answer.who]!
    const { call } = process
    if (!call || call.id !== answer.call || !answer.isDue)
      throw new BrokenPromise(
        TerminalCheck.ANSWERS,
        "nobody waits for this answer",
        `process ${answer.who}, call ${answer.call}`,
      )
    process.call = undefined
    if (answer.result < 0) return this.failed(process, call, answer.result)
    if (call.bytes) return this.wrote(process, call, call.bytes, answer)
    this.wasRead(process, call, answer)
  }

  /** Whether nobody of that side is left. */
  private isDeserted(masters: boolean): boolean {
    return this.processes.every((process) => process.isMaster !== masters || process.ended)
  }

  private failed(process: Process, call: Call, result: number): void {
    if (result === -EINTR && call.interrupted) return this.witness(TerminalWitness.INTERRUPTED)
    if (result === -EIO && this.disposed) return
    if (result === -EIO && this.canHangUp(process, call)) {
      if (!call.bytes)
        this.witness(process.isMaster ? TerminalWitness.DESERTED : TerminalWitness.HUNG_UP)
      return
    }
    throw new BrokenPromise(
      TerminalCheck.ERRORS,
      "a call failed for no reason",
      `process ${process.who}: ${result}`,
    )
  }

  /** The other side is gone, and has left nothing to read. */
  private canHangUp(process: Process, { bytes }: Call): boolean {
    if (process.isMaster) return !bytes && this.isDeserted(false) && this.output.pending === 0
    return this.isDeserted(true) && (bytes !== undefined || this.input.pending === 0)
  }

  private wrote(process: Process, call: Call, bytes: Uint8Array, { result, at }: Answer): void {
    if (result === 0 || result > bytes.length)
      throw new BrokenPromise(TerminalCheck.DATA, "a write took an impossible amount", `${result}`)
    if (at > call.since) this.witness(TerminalWitness.FULL)
    process.written += result
    const stream = process.isMaster ? this.input : this.output
    stream.add(bytes.subarray(0, result), at)
  }

  private wasRead(process: Process, call: Call, { result, bytes, at }: Answer): void {
    const stream = process.isMaster ? this.output : this.input
    const { pending } = stream
    if (bytes.length !== result || result > call.size || !stream.take(bytes))
      throw new BrokenPromise(
        TerminalCheck.DATA,
        "a read got other bytes than were written",
        `process ${process.who}: ${result}`,
      )
    if (process.isMaster && result === 0)
      throw new BrokenPromise(TerminalCheck.ERRORS, "a master read nothing", String(process.who))
    if (!process.isMaster && !this.isDeserted(true)) this.checkAmount(call, result, pending, at)
  }

  /** A slave may get less than its read waits for, but only once the time is over. */
  private checkAmount(call: Call, result: number, pending: number, at: number): void {
    const { vmin } = this.mode
    if (result >= Math.max(1, Math.min(vmin, call.size))) return
    const wasDue = result === 0 ? vmin === 0 && pending === 0 : result === pending
    if (!wasDue || at + ROUNDING_MS < this.deadlineOf(call.since))
      throw new BrokenPromise(
        TerminalCheck.TIME,
        "a read ended too early",
        `${result} bytes after ${at - call.since} ms`,
      )
    this.witness(result === 0 ? TerminalWitness.TIMED_OUT : TerminalWitness.SHORT)
  }

  /** When the time of a read is over that began at `start`. With `vmin`, each byte starts it again. */
  private deadlineOf(start: number): number {
    const { vmin, vtime } = this.mode
    if (vtime === 0) return Infinity
    const from = vmin === 0 ? start : Math.max(start, this.input.lastArrival)
    return from + vtime * VTIME_MS
  }

  private checkWait(process: Process, now: number): void {
    const { call, who } = process
    if (!call || (process.stopped && !this.disposed)) return
    if (this.isOver(process, call, now))
      throw new BrokenPromise(
        TerminalCheck.WAITS,
        `a ${call.bytes ? "write" : "read"} waits for nothing`,
        `process ${who}, for ${now - call.since} ms`,
      )
  }

  private isOver(process: Process, call: Call, now: number): boolean {
    if (this.disposed || call.interrupted) return true
    if (call.bytes) return this.isWriteOver(process)
    if (process.isMaster) return this.output.pending > 0 || this.isDeserted(false)
    if (this.isDeserted(true)) return true
    const { vmin } = this.mode
    const { pending } = this.input
    if (pending >= Math.max(1, Math.min(vmin, call.size))) return true
    const isTimed = vmin === 0 || pending > 0
    return isTimed && now > this.deadlineOf(call.resumed) + LATE_MS
  }

  /** There is always room when nothing is on its way. */
  private isWriteOver({ isMaster: fromMaster }: Process): boolean {
    if (fromMaster) return this.input.pending === 0
    return this.output.pending === 0 || this.isDeserted(true)
  }
}
