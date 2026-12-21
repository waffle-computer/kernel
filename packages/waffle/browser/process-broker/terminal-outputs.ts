import { allocateSharedControl } from "../../memory/control.js"
import { bytes, type BufferCharge, type RuntimeReservations } from "../../memory/reservations.js"
import { IdleSlabPool, type SlabPoolClock } from "../../memory/slab-pool.js"
import type { ProcessTable } from "../../proc/table.js"
import {
  resetTerminalOutputBuffer,
  TERMINAL_OUTPUT_BUFFER_BYTES,
  TerminalOutputBudget,
  type TerminalOutputDelivery,
  type TerminalOutputReader,
} from "../terminal-output.js"
import type { RuntimeRootOptions } from "../process-broker.js"

/** Bounded slab pool cap for proven-unmapped retired 65,568 B terminal rings (<= 512 KiB). */
const TERMINAL_RING_POOL_MAX = 8

interface OrderChargeTrack {
  readonly charge: BufferCharge
  mappers: number
  budgetLive: boolean
  exposed: boolean
  unproven: boolean
}

interface RingChargeTrack {
  buffer: SharedArrayBuffer | undefined
  charge: BufferCharge | undefined
  readerRetired: boolean
  workerDone: boolean
  workerProven: boolean
  exposed: boolean
  settled: boolean
}

export interface TrackedTerminalOutput {
  readonly reader: TerminalOutputReader
  /**
   * Settle this Worker's mapping of BOTH the per-image output ring (gated on `reader.retire()`
   * as well as proven physical exit) and the root budget's shared order word.
   */
  settle(proven: boolean): void
}

/** Root destinations own their readers' accepted bytes until those bytes are delivered. */
export class TerminalOutputs {
  readonly #destinations = new Map<number, TerminalOutputDelivery | undefined>()
  readonly #budgets = new Map<number, TerminalOutputBudget>()
  readonly #holds = new Map<number, number>()
  readonly #orders = new Map<SharedArrayBuffer, OrderChargeTrack>()
  readonly #rings = new Set<RingChargeTrack>()
  readonly #ringPool: IdleSlabPool<SharedArrayBuffer>
  #allExposed = false
  #disposed = false

  constructor(
    private readonly options: {
      readonly table: ProcessTable
      readonly reservations?: RuntimeReservations
      readonly processesPrivate?: () => boolean
      readonly ringPoolClock?: SlabPoolClock | undefined
    },
    private readonly suspended: () => boolean,
    private readonly report: (error: unknown) => void,
  ) {
    this.#ringPool = new IdleSlabPool({
      capacity: TERMINAL_RING_POOL_MAX,
      clock: options.ringPoolClock,
    })
  }

  register(rootPid: number, output: TerminalOutputDelivery | undefined): void {
    this.#destinations.set(rootPid, output)
  }

  hasBudget(rootPid: number): boolean {
    return this.#budgets.has(rootPid)
  }

  /**
   * Keep `rootPid`'s existing `TerminalOutputBudget` alive across in-place exec replacement so a
   * silent sole writer does not delete and recreate its 4-byte order word post-seal. Releasing the
   * hold prunes the budget immediately if no live readers remain.
   */
  holdBudget(rootPid: number): () => void {
    this.#holds.set(rootPid, (this.#holds.get(rootPid) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.#holds.get(rootPid)
      if (!current) return
      if (current <= 1) this.#holds.delete(rootPid)
      else this.#holds.set(rootPid, current - 1)
      this.#pruneIfEmpty(rootPid)
    }
  }

  /** Upgrade all live and future terminal ring and budget order-word holds to externally exposed. */
  exposeAll(): void {
    this.#allExposed = true
    this.#ringPool.flush()
    for (const track of this.#orders.values()) {
      track.exposed = true
      track.charge.expose()
    }
    for (const track of this.#rings) {
      track.exposed = true
      track.buffer = undefined
      track.charge?.expose()
    }
  }

  /** Flush all pooled rings and refuse future pool insertions once broker disposal starts. */
  dispose(): void {
    this.#disposed = true
    this.#ringPool.dispose()
  }

  /**
   * Open a reader and track BOTH its per-image ring (65,568 B) and its root budget's shared
   * order word (4 B) through one unified settlement callback across main, restore, in-place, and
   * secondary launches. Ring release waits for BOTH `reader.retire()` (so unread bytes are copied
   * out first) AND proven physical Worker exit.
   */
  openTracked(rootPid: number): TrackedTerminalOutput {
    const budget = this.#ensureBudget(rootPid)
    const ringTrack: RingChargeTrack = {
      buffer: undefined,
      charge: undefined,
      readerRetired: false,
      workerDone: false,
      workerProven: false,
      exposed: this.#isExposed(),
      settled: false,
    }
    let reader: TerminalOutputReader
    try {
      reader = budget.open(undefined, () => {
        ringTrack.readerRetired = true
        this.#tryFinishRing(ringTrack)
      })
    } catch (error) {
      this.#pruneIfEmpty(rootPid)
      throw error
    }
    const order = reader.connection.order
    const orderTrack = this.#trackOrder(order)
    if (orderTrack) orderTrack.mappers++
    const ringCharge = this.options.reservations?.charge("control", reader.connection.buffer)
    if (ringCharge) {
      ringTrack.charge = ringCharge
      if (this.#isExposed()) ringTrack.exposed = true
      if (ringTrack.exposed) ringCharge.expose()
      else ringTrack.buffer = reader.connection.buffer
      ringCharge.defer()
      this.#rings.add(ringTrack)
      this.#tryFinishRing(ringTrack)
    }
    let settled = false
    return {
      reader,
      settle: (proven: boolean) => {
        if (settled) return
        settled = true
        ringTrack.workerDone = true
        ringTrack.workerProven = proven
        this.#tryFinishRing(ringTrack)
        this.#settleOrderMapper(order, proven)
      },
    }
  }

  pending(rootPid: number): number | undefined {
    return this.#budgets.get(rootPid)?.pending()
  }

  get rootCount(): number {
    return this.#destinations.size
  }

  snapshot(rootPid: number): { readers: number; pending: number; available: number } | undefined {
    const budget = this.#budgets.get(rootPid)
    if (!budget) return
    return {
      readers: budget.readers.size,
      pending: budget.pending(),
      available: budget.available(),
    }
  }

  clear(): void {
    this.dispose()
    this.#destinations.clear()
    this.#holds.clear()
    for (const budget of this.#budgets.values()) this.#budgetRemoved(budget)
    this.#budgets.clear()
  }

  service(rootPid: number): void {
    const budget = this.#budgets.get(rootPid)
    if (!budget || this.suspended()) return
    const destination = this.forProcess(rootPid)
    try {
      budget.service(destination ?? ((_target, data) => data.length))
    } catch (error) {
      this.report(error)
    }
    this.#pruneIfEmpty(rootPid)
  }
  retire(rootPid: number): void {
    this.#destinations.delete(rootPid)
    this.#holds.delete(rootPid)
    const budget = this.#budgets.get(rootPid)
    this.#budgets.delete(rootPid)
    if (budget) this.#budgetRemoved(budget)
    const pending = budget?.pending()
    // The destination is gone. Say so instead of dropping accepted bytes silently.
    if (pending)
      this.report(
        new Error(`root ${rootPid} retired with ${pending} terminal output bytes undelivered`),
      )
  }

  #isExposed(): boolean {
    return this.#allExposed || this.options.processesPrivate?.() === false
  }

  #allocate(length: number): SharedArrayBuffer {
    const reservations = this.options.reservations
    if (
      reservations &&
      length === TERMINAL_OUTPUT_BUFFER_BYTES &&
      !this.#disposed &&
      !this.#isExposed()
    ) {
      const pooled = this.#ringPool.take()
      if (pooled) return pooled
    }
    if (reservations) {
      return reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(length),
      })
    }
    return allocateSharedControl(length)
  }

  #ensureBudget(rootPid: number): TerminalOutputBudget {
    let budget = this.#budgets.get(rootPid)
    if (!budget) {
      budget = new TerminalOutputBudget(undefined, (length) => this.#allocate(length))
      this.#budgets.set(rootPid, budget)
      // Track the 4-byte order word immediately so an ENOMEM on reader allocation releases it cleanly.
      this.#trackOrder(budget.orderBuffer)
    }
    return budget
  }

  #pruneIfEmpty(rootPid: number): void {
    const budget = this.#budgets.get(rootPid)
    if (!budget || budget.readers.size > 0 || this.#holds.has(rootPid)) return
    this.#budgets.delete(rootPid)
    this.#budgetRemoved(budget)
  }

  #trackOrder(order: SharedArrayBuffer): OrderChargeTrack | undefined {
    const existing = this.#orders.get(order)
    if (existing) return existing
    const charge = this.options.reservations?.charge("control", order)
    if (!charge) return undefined
    const exposed = this.#isExposed()
    if (exposed) charge.expose()
    charge.defer()
    const track: OrderChargeTrack = {
      charge,
      mappers: 0,
      budgetLive: true,
      exposed,
      unproven: false,
    }
    this.#orders.set(order, track)
    return track
  }

  #tryFinishRing(track: RingChargeTrack): void {
    if (track.settled || !track.charge) return
    if (track.workerDone && !track.workerProven) {
      track.settled = true
      track.buffer = undefined
      this.#rings.delete(track)
      track.charge.unproven()
      return
    }
    if (!track.readerRetired || !track.workerDone) return
    track.settled = true
    const buffer = track.buffer
    track.buffer = undefined
    this.#rings.delete(track)
    track.charge.undefer()
    if (track.exposed || this.#isExposed()) return
    if (!buffer || buffer.byteLength !== TERMINAL_OUTPUT_BUFFER_BYTES || this.#disposed) {
      track.charge.release()
      return
    }
    this.#ringPool.offer(buffer, [track.charge], resetTerminalOutputBuffer)
  }

  #budgetRemoved(budget: TerminalOutputBudget): void {
    const order = budget.orderBuffer
    const track = this.#orders.get(order)
    if (!track) return
    track.budgetLive = false
    this.#tryFinishOrder(order, track)
  }

  #settleOrderMapper(order: SharedArrayBuffer, proven: boolean): void {
    const track = this.#orders.get(order)
    if (!track) return
    if (track.mappers > 0) track.mappers--
    if (!proven) {
      track.unproven = true
      track.charge.unproven()
    }
    this.#tryFinishOrder(order, track)
  }

  #tryFinishOrder(order: SharedArrayBuffer, track: OrderChargeTrack): void {
    if (track.budgetLive || track.mappers > 0) return
    this.#orders.delete(order)
    if (track.unproven) return
    track.charge.undefer()
    if (!track.exposed) track.charge.release()
  }
  forProcess(pid: number): TerminalOutputDelivery | undefined {
    const rootPid = this.options.table.get(pid)?.rootPid
    if (rootPid !== undefined && this.#destinations.has(rootPid))
      return this.#destinations.get(rootPid)
    for (;;) {
      if (this.#destinations.has(pid)) return this.#destinations.get(pid)
      const parent = this.options.table.parentOf(pid)
      if (!parent) return undefined
      pid = parent
    }
  }
}

export function rootOutput(options: RuntimeRootOptions): TerminalOutputDelivery | undefined {
  const { output, tryOutput } = options
  if (output && tryOutput) throw new TypeError("root output and tryOutput are exclusive")
  if (tryOutput) return (target, data) => tryOutput(target, data)
  if (!output) return undefined
  return (target, data) => {
    output(target, data)
    return data.length
  }
}
