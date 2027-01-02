import { Answer, type RustCore } from "../../core.ts"
import { DISK_OWNER, Errno } from "../../tables/layout.ts"
import { BufferAction, MappingCalls, PartState } from "../calls.ts"
import { type FromPage, RECHECK_MS, type ToPage } from "./mail.ts"
import { owes } from "./table.ts"

interface Waiting {
  readonly request: number
  readonly result: PromiseWithResolvers<number>
  timer?: ReturnType<typeof setTimeout>
}

const tellPage = (message: ToPage): void => postMessage(message)
const workers = new WeakMap<RustCore, WorkerBuffers>()

/** All programs on this Worker see the same wrapper, even across a suspension. */
export function workerBuffers(
  core: RustCore,
  post: (message: ToPage) => void = tellPage,
): WorkerBuffers {
  let buffers = workers.get(core)
  if (!buffers) {
    buffers = new WorkerBuffers(core, post)
    workers.set(core, buffers)
  }
  return buffers
}

export class WorkerBuffers {
  private readonly homes = new Map<number, SharedArrayBuffer>()
  private readonly pending = new Map<number, Waiting>()
  private readonly calls: MappingCalls
  private readonly caller: number
  private readonly owner: number
  private readonly words: Int32Array
  private tellHeard = (): void => {}
  private next = 0
  private closed = false

  constructor(
    core: RustCore,
    private readonly post: (message: ToPage) => void,
  ) {
    this.calls = new MappingCalls(core)
    this.caller = core.caller(0)
    this.owner = core.worker
    this.words = new Int32Array(core.modules.tables.buffer)
  }

  get(part: number): SharedArrayBuffer | undefined {
    return this.homes.get(part)
  }

  /** Outside Busy. Success requires both local delivery and a usable row. */
  request(part: number): Promise<number> {
    if (this.closed) return Promise.resolve(Errno.IO)
    const earlier = this.pending.get(part)
    if (earlier) return earlier.result.promise
    const waiting: Waiting = { request: ++this.next, result: Promise.withResolvers<number>() }
    this.pending.set(part, waiting)
    this.check(part)
    if (!this.pending.has(part)) return waiting.result.promise
    try {
      this.post({ wantPart: part, request: waiting.request })
    } catch {
      this.finish(part, Errno.IO)
    }
    return waiting.result.promise
  }

  leaving(part: number): void {
    if (!this.closed) this.post({ leavingPart: part })
  }

  /**
   * This Worker has to go back to its event loop: a message is on its way, or a timer has to finish a drop or a request. A Worker that
   * would else sleep without hearing messages reads its wake word before it asks this.
   */
  isDue(): boolean {
    if (this.closed) return false
    return this.pending.size > 0 || owes(this.words, this.owner, (part) => this.homes.has(part))
  }

  /** Settled when what is due may have changed. Only the last one who asks hears it. */
  heard(): Promise<void> {
    return new Promise((resolve) => (this.tellHeard = resolve))
  }

  /** A disk Worker can serve another mount after this one. */
  close(): void {
    this.closed = true
    this.homes.clear()
    for (const part of this.pending.keys()) this.finish(part, Errno.IO)
  }

  receive(message: FromPage): void {
    if (this.closed) return
    this.take(message)
    this.tellHeard()
  }

  private take(message: FromPage): void {
    if ("forgetPart" in message) {
      const part = message.forgetPart
      this.finish(part, Errno.AGAIN)
      if (this.homes.delete(part)) this.drop(part)
      return
    }
    if ("home" in message) {
      if (!this.homes.has(message.home)) this.homes.set(message.home, message.buffer)
      return this.check(message.home)
    }
    const { answeredPart: part, request, errno } = message
    if (this.pending.get(part)?.request !== request) return
    if (errno) return this.finish(part, errno)
    this.check(part)
  }

  private check(part: number): void {
    const waiting = this.pending.get(part)
    if (!waiting) return
    clearTimeout(waiting.timer)
    const state = this.calls.call("mapping_part", this.caller, part)
    if (state === PartState.Refused) return this.finish(part, Errno.NOMEM)
    if (state === PartState.None || state === PartState.Leaving)
      return this.finish(part, Errno.AGAIN)
    if (state < 0 && state !== Answer.BUSY) return this.finish(part, -state)
    if (state > 0 && this.owner === DISK_OWNER && !this.calls.part().stored)
      return this.finish(part, Errno.AGAIN)
    if ((state === PartState.Ready || state === PartState.Full) && this.homes.has(part))
      return this.finish(part, Answer.DONE)
    waiting.timer = setTimeout(() => this.check(part), RECHECK_MS)
  }

  private finish(part: number, errno: number): void {
    const waiting = this.pending.get(part)
    if (!waiting) return
    clearTimeout(waiting.timer)
    this.pending.delete(part)
    waiting.result.resolve(errno)
    this.tellHeard()
  }

  /** The bit protects this row even across a lock retry. Forget the wrapper first. */
  private drop(part: number): void {
    if (this.closed) return
    const result = this.calls.call(
      "mapping_buffer",
      this.caller,
      part,
      BufferAction.Drop,
      this.owner,
    )
    if (result === Answer.BUSY || result === -Errno.BUSY) {
      setTimeout(() => this.drop(part), RECHECK_MS)
      return
    }
    if (result !== Answer.DONE) throw new Error(`cannot drop mapped part ${part} (${result})`)
    this.tellHeard()
  }
}
