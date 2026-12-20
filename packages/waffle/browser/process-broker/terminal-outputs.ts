import type { BufferCharge, RuntimeReservations } from "../../memory/reservations.js"
import type { ProcessTable } from "../../proc/table.js"
import {
  TerminalOutputBudget,
  type TerminalOutputDelivery,
  type TerminalOutputReader,
} from "../terminal-output.js"
import type { RuntimeRootOptions } from "../process-broker.js"

interface OrderChargeTrack {
  readonly charge: BufferCharge
  mappers: number
  budgetLive: boolean
  exposed: boolean
  unproven: boolean
}

export interface TrackedTerminalOutput {
  readonly reader: TerminalOutputReader
  /** Settle this Worker's mapping of the budget's shared order word once its exit is proven. */
  settleOrder(proven: boolean): void
}

/** Root destinations own their readers' accepted bytes until those bytes are delivered. */
export class TerminalOutputs {
  readonly #destinations = new Map<number, TerminalOutputDelivery | undefined>()
  readonly #budgets = new Map<number, TerminalOutputBudget>()
  readonly #holds = new Map<number, number>()
  readonly #orders = new Map<SharedArrayBuffer, OrderChargeTrack>()
  #allExposed = false

  constructor(
    private readonly options: {
      readonly table: ProcessTable
      readonly reservations?: RuntimeReservations
      readonly processesPrivate?: () => boolean
    },
    private readonly suspended: () => boolean,
    private readonly report: (error: unknown) => void,
  ) {}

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

  /** Upgrade all live and future budget order-word holds to externally exposed. */
  exposeAll(): void {
    this.#allExposed = true
    for (const track of this.#orders.values()) {
      track.exposed = true
      track.charge.expose()
    }
  }

  open(rootPid: number): TerminalOutputReader {
    return this.#ensureBudget(rootPid).open()
  }

  /** Open a reader and track its Worker as a deferred mapper of the budget's 4-byte order word. */
  openTracked(rootPid: number): TrackedTerminalOutput {
    const budget = this.#ensureBudget(rootPid)
    let reader: TerminalOutputReader
    try {
      reader = budget.open()
    } catch (error) {
      this.#pruneIfEmpty(rootPid)
      throw error
    }
    const order = budget.orderBuffer
    const track = this.#trackOrder(order)
    if (track) track.mappers++
    let settled = false
    return {
      reader,
      settleOrder: (proven: boolean) => {
        if (settled) return
        settled = true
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

  #ensureBudget(rootPid: number): TerminalOutputBudget {
    let budget = this.#budgets.get(rootPid)
    if (!budget) this.#budgets.set(rootPid, (budget = new TerminalOutputBudget()))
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
    const exposed = this.#allExposed || this.options.processesPrivate?.() === false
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
