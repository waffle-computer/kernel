import { bytes } from "../../../memory/platform.ts"
import {
  SharedMemoryAdmissionError,
  type RuntimeReservations,
} from "../../../memory/reservations.ts"
import { Answer, type RustCore } from "../../core.ts"
import { DISK_OWNER, Errno } from "../../tables/layout.ts"
import { BufferAction, PartState } from "../calls.ts"
import { PIECE_WITH_NOTE } from "../home.ts"
import { type FromPage, pause, type Recipient, type ToPage } from "./mail.ts"
import { known, PageTable } from "./table.ts"

const LABEL = "control"
const SHARED = 1

interface Destinations {
  all(): Iterable<Recipient>
  current(target: Recipient): boolean
  /** After something was posted to it, or its bit was taken back. It may sleep without hearing messages. */
  wake(owner: number): void
  failed(error: unknown): void
}

/** Keeps only these of the system, because the browser may never say whether a Worker has gone. */
function settling(
  ledger: RuntimeReservations | undefined,
  buffers: SharedArrayBuffer[],
): (proven: boolean) => void {
  return (proven) => {
    for (const buffer of buffers.splice(0)) {
      if (proven) ledger?.release(LABEL, buffer)
      else ledger?.charge(LABEL, buffer)?.unproven()
    }
  }
}

export class PageBuffers {
  private readonly homes = new Map<number, SharedArrayBuffer>()
  private readonly tails = new Map<number, Promise<number>>()
  private readonly table: PageTable

  constructor(
    page: { readonly ready: RustCore | undefined },
    private readonly ledger: RuntimeReservations | undefined,
    private readonly workers: Destinations,
  ) {
    this.table = new PageTable(page)
  }

  get(part: number): SharedArrayBuffer | undefined {
    return this.homes.get(part)
  }

  request(part: number): Promise<number> {
    return this.queue(part, () => this.deliver(part))
  }

  /** Only after the Worker has joined. A rejected start never acquires a bit. */
  welcome(target: Recipient): void {
    for (const part of this.homes.keys()) void this.queue(part, () => this.deliver(part, target))
  }

  receive(target: Recipient, message: ToPage): void {
    // It asks for nothing, and the row is read again. The Worker may have been ended right after it retired the part, while others still
    // have the buffer.
    if ("leavingPart" in message) return this.leaving(message.leavingPart)
    if (!this.workers.current(target)) return
    const { wantPart: part, request } = message
    const result = this.queue(part, () => this.deliver(part, target))
    // Whoever hears nothing would wait for ever.
    void result.then((errno) => this.insist(target, { answeredPart: part, request, errno }))
  }

  /** After the save owner has entered Leaving and let go of Busy. */
  leaving(part: number): void {
    void this.queue(part, () => this.retire(part))
  }

  /** Stop accepting work before waiting for physical exits. */
  stop(): void {
    this.table.stop()
  }

  /** Stops too. Call what this answers once it is known whether every Worker has gone. */
  leave(): (proven: boolean) => void {
    this.stop()
    const buffers = Array.from(this.homes.values())
    this.homes.clear()
    return settling(this.ledger, buffers)
  }

  /** Only requests for the same row have to wait for one another. */
  private queue(part: number, work: () => Promise<number>): Promise<number> {
    const before = this.tails.get(part) ?? Promise.resolve()
    const next: Promise<number> = before
      .then(work)
      .catch((error: unknown) => {
        this.workers.failed(error)
        return Errno.IO
      })
      .finally(() => {
        if (this.tails.get(part) === next) this.tails.delete(part)
      })
    this.tails.set(part, next)
    return next
  }

  private async deliver(part: number, target?: Recipient): Promise<number> {
    const { state, row } = await this.table.read(part)
    if (target && !this.workers.current(target)) return Errno.AGAIN
    if (state < 0) return -state
    if (!row || state === PartState.Leaving) return Errno.AGAIN
    if (state === PartState.Refused) return Errno.NOMEM
    if (target?.number === DISK_OWNER && !row.stored) return Errno.AGAIN
    if (state !== PartState.Asked) {
      const buffer = this.homes.get(part)
      if (!buffer) return Errno.IO
      return target ? this.share(part, buffer, target) : Answer.DONE
    }
    return this.publish(part, row.pieces, target)
  }

  private async publish(part: number, pieces: number, target?: Recipient): Promise<number> {
    const buffer = this.allocate(pieces) ?? (await this.allocateLater(pieces))
    if (!buffer) {
      const answer = await this.table.change(part, BufferAction.Refuse)
      return answer === Answer.DONE ? Errno.NOMEM : -answer
    }
    this.homes.set(part, buffer)
    let error: number = Answer.DONE
    for (const recipient of this.workers.all()) {
      const result = await this.share(part, buffer, recipient)
      if (recipient.worker === target?.worker) error = result
    }
    const ready = await this.table.change(part, BufferAction.Ready)
    if (ready === -Errno.AGAIN) this.leaving(part)
    return ready === Answer.DONE ? error : -ready
  }

  private allocate(pieces: number): SharedArrayBuffer | undefined {
    if (!this.ledger || this.table.closed) return
    try {
      return this.ledger.buffer(LABEL, {
        kind: "fixed-buffer",
        length: bytes(pieces * PIECE_WITH_NOTE),
      })
    } catch (error) {
      if (!(error instanceof SharedMemoryAdmissionError || error instanceof RangeError)) throw error
      return undefined
    }
  }

  /**
   * The same as others go, as long as there are some. It waits only for those that are there now, so it ends, however often programs map
   * and unmap something meanwhile.
   */
  private async allocateLater(pieces: number): Promise<SharedArrayBuffer | undefined> {
    const homes = new Map(this.homes)
    while (await this.makeRoom(homes)) {
      const buffer = this.allocate(pieces)
      if (buffer) return buffer
    }
    return undefined
  }

  /** Until one of `homes` has gone. False when none of them goes. Each one is tried once, and isn't among them any more after that. */
  private async makeRoom(homes: Map<number, SharedArrayBuffer>): Promise<boolean> {
    for (const [part, home] of homes) {
      const { state } = await this.table.read(part)
      const isThere = home === this.get(part)
      if (isThere && state !== PartState.Leaving) continue
      homes.delete(part)
      if (isThere) await this.queue(part, () => this.retire(part))
      // That can fail, and then it is still there.
      if (home !== this.get(part)) return true
    }
    return false
  }

  private async share(part: number, buffer: SharedArrayBuffer, target: Recipient): Promise<number> {
    const owner = target.number
    const result = await this.table.step((calls, caller) => {
      if (!this.workers.current(target)) return -Errno.AGAIN
      const sent = calls.call("mapping_buffer", caller, part, BufferAction.Share, owner)
      if (sent !== SHARED) return sent
      return this.post(target, { home: part, buffer }) ? Answer.DONE : SHARED
    })
    if (result !== SHARED) return result === Answer.DONE ? Answer.DONE : -result
    // The post threw. Nobody received this instance, and this row's next
    // delivery cannot start before we have undone this particular Share.
    const undone = await this.onceNotBusy(part, BufferAction.Drop, owner)
    if (undone !== Answer.DONE && !this.table.closed)
      throw new Error(`cannot undo delivery of mapped part ${part} (${undone})`)
    // It may have seen the bit and stay awake for a message that never comes.
    this.workers.wake(owner)
    return Errno.IO
  }

  private post({ number, worker }: Recipient, message: FromPage): boolean {
    try {
      worker.postMessage(message)
    } catch (error) {
      this.workers.failed(error)
      return false
    }
    this.workers.wake(number)
    return true
  }

  private async retire(part: number): Promise<number> {
    const { state, row } = await this.table.read(part)
    if (state !== PartState.Leaving || !row) return Errno.AGAIN
    for (const target of this.workers.all()) {
      if (!known(row, target.number)) continue
      await this.insist(target, { forgetPart: part })
    }
    const result = await this.onceNotBusy(part, BufferAction.Free)
    if (result === Answer.DONE) this.release(part)
    return Math.abs(result)
  }

  /** Posts again until that works or the Worker is gone. */
  private async insist(target: Recipient, message: FromPage): Promise<void> {
    while (!this.table.closed && this.workers.current(target)) {
      if (this.post(target, message)) return
      await pause()
    }
  }

  /** A Worker can hold the part for a moment, also with nothing but the mark of a buffer that never came. */
  private async onceNotBusy(part: number, action: BufferAction, owner?: number): Promise<number> {
    for (;;) {
      const result = await this.table.change(part, action, owner)
      if (result !== -Errno.BUSY) return result
      await pause()
    }
  }

  private release(part: number): void {
    const buffer = this.homes.get(part)
    if (!buffer) return
    this.homes.delete(part)
    this.ledger?.release(LABEL, buffer)
  }
}
