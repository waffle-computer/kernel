import { objectFreeze } from "../intrinsics/core.js"
import { SleepWaitKind, type SleepWait } from "../../core/control/sleep.js"
import type { DirectoryHandle } from "../directory.js"
import type { TtyCaller } from "./caller.js"
import type { TtyDiscipline, TtyReadOutcome } from "./discipline.js"
import type { TtyParkContext } from "./controller.js"
import { TtyRole, type Termios } from "./table.js"

/** Live requests own a parked lane. Logical waits are tied to the retained epoch. */
export const TtyWaiterKind = objectFreeze({
  READ: "read",
  WRITE: "write",
  SETTER: "setter",
  DORMANT_READ: "dormant-read",
  DORMANT_POLL: "dormant-poll",
  RESUMING_READ: "resuming-read",
} as const)

export interface ReadWaiter {
  readonly kind: typeof TtyWaiterKind.READ
  readonly imageKey: number
  readonly caller: TtyCaller
  readonly role: TtyRole
  readonly maxBytes: number
  readonly keepOpenOnSlaveHup: boolean
  readonly park: TtyParkContext
  timer?: ReturnType<typeof setTimeout>
  readonly timing: ReadTiming
  readonly wakeId?: number
  timerExpired: boolean
  interrupted: boolean
  settled: boolean
}

export interface WriteWaiter {
  readonly kind: typeof TtyWaiterKind.WRITE
  readonly imageKey: number
  readonly caller: TtyCaller
  readonly role: TtyRole
  readonly bytes: Uint8Array
  readonly park: TtyParkContext
  interrupted: boolean
  settled: boolean
}

/** A `TCSETSW` or `TCSETSF` that waits its turn (`setterMustWait`). */
export interface SetterWaiter {
  readonly kind: typeof TtyWaiterKind.SETTER
  readonly imageKey: number
  readonly caller: TtyCaller
  readonly role: TtyRole
  readonly termios: Termios
  readonly flushInput: boolean
  readonly park: TtyParkContext
  interrupted: boolean
  settled: boolean
}

export type ParkedWaiter = ReadWaiter | WriteWaiter | SetterWaiter
export type TtyWaiter = ParkedWaiter | DormantWaiter | ResumingRead

export function isParked(waiter: TtyWaiter): waiter is ParkedWaiter {
  return (
    waiter.kind === TtyWaiterKind.READ ||
    waiter.kind === TtyWaiterKind.WRITE ||
    waiter.kind === TtyWaiterKind.SETTER
  )
}

/**
 * Whether a blocked slave write or another setter is ahead of `setter`, or of a new one. The write's
 * bytes take the settings it started with. The other setter keeps the order when that write is
 * cancelled between their turns.
 */
export function setterMustWait(waiters: readonly TtyWaiter[], setter?: SetterWaiter): boolean {
  for (const waiter of waiters) {
    if (waiter === setter) return false
    const ahead =
      waiter.kind === TtyWaiterKind.SETTER ||
      (waiter.kind === TtyWaiterKind.WRITE && waiter.role === TtyRole.SLAVE)
    if (ahead && !waiter.settled && waiter.park.isCancelled?.() !== true) return true
  }
  return false
}

const VTIME_UNIT_NS = 100_000_000n

/** The same clock follows a read through withdrawal, restoration and a second park. */
export class ReadTiming {
  deadlineNs?: bigint
  private input?: number
  private reset?: number
  private termios?: number

  update(d: TtyDiscipline, now: () => bigint): void {
    if (!d.masterOpen || d.isCanonical || !d.vtime || (d.vmin > 0 && !d.fionreadBytes)) {
      this.deadlineNs = undefined
      return
    }
    if (
      this.deadlineNs !== undefined &&
      this.termios === d.termiosEpoch &&
      this.reset === d.inputResetEpoch &&
      (!d.vmin || this.input === d.inputEpoch)
    )
      return
    this.termios = d.termiosEpoch
    this.reset = d.inputResetEpoch
    this.input = d.inputEpoch
    this.deadlineNs = now() + BigInt(d.vtime) * VTIME_UNIT_NS
  }
}

interface SleepPair {
  readonly waiters: TtyWaiter[]
  readonly wakingWaiters: boolean
  readonly discipline: TtyDiscipline
  readonly slaveEndpointId: number
}

export type WakeTty = (sleepId: number) => void
interface Subscription {
  readonly sleepId: number
  readonly holder: number
  readonly handle: DirectoryHandle
  readonly onWake: WakeTty
  readonly pairs: readonly SleepPair[]
  settled: boolean
}

export type DormantWaiter =
  | (Subscription & { readonly kind: typeof TtyWaiterKind.DORMANT_POLL })
  | (Subscription & {
      readonly kind: typeof TtyWaiterKind.DORMANT_READ
      readonly read: ResumingRead
    })

/** After the one-shot trigger has gone, input can still reset VTIME before the new lane arrives. */
export interface ResumingRead {
  readonly kind: typeof TtyWaiterKind.RESUMING_READ
  readonly sleepId: number
  readonly pair: SleepPair
  holder: number
  readonly pid: number
  readonly maxBytes: number
  readonly timing: ReadTiming
  readonly withdrawn?: true
  /** Input woke the program, which has not asked for it yet. A parked read would have it already. */
  promised: boolean
  hungUp?: TtyReadOutcome
  settled: boolean
}

export function isPromised(waiter: TtyWaiter): waiter is ResumingRead {
  return waiter.kind === TtyWaiterKind.RESUMING_READ && waiter.promised
}

export function trackRead(read: ResumingRead, now: () => bigint): void {
  const d = read.pair.discipline
  read.timing.update(d, now)
  // Master close discards all input after this pass. Assign each parked reader its own share.
  if (!d.masterOpen) read.hungUp ??= d.readParkedSlave(read.maxBytes, false)
}

function remove(pair: SleepPair, waiter: DormantWaiter | ResumingRead): void {
  waiter.settled = true
  if (pair.wakingWaiters) return
  const index = pair.waiters.indexOf(waiter)
  if (index >= 0) pair.waiters.splice(index, 1)
}

type SleepEntry = DormantWaiter | ResumingRead
export const WITHDRAWN_READ = 0

/** One trigger per sleep and one outstanding read per (single-threaded) sleeping process.
 * A poll shares its trigger across pairs, so retiring one interest retires every sibling. */
export class TtySleeps {
  private readonly byId = new Map<number, SleepEntry>()
  private readonly byHolder = new Map<number, SleepEntry>()

  private install(entry: SleepEntry): void {
    if (entry.sleepId !== WITHDRAWN_READ) this.byId.set(entry.sleepId, entry)
    this.byHolder.set(entry.holder, entry)
    if (entry.kind === TtyWaiterKind.RESUMING_READ) {
      entry.pair.waiters.push(entry)
      return
    }
    for (const pair of entry.pairs) pair.waiters.push(entry)
  }

  private drop(entry: SleepEntry): void {
    this.byId.delete(entry.sleepId)
    this.byHolder.delete(entry.holder)
    if (entry.settled) return
    if (entry.kind === TtyWaiterKind.RESUMING_READ) return remove(entry.pair, entry)
    for (const pair of entry.pairs) remove(pair, entry)
  }

  /** A successful withdrawal can precede the reserve or a refusal by several owner turns. */
  withdraw(pair: SleepPair, waiter: ReadWaiter): void {
    if (waiter.wakeId === undefined) return
    const { holder, pid } = waiter.caller
    if (this.byHolder.has(holder)) return
    this.install({
      kind: TtyWaiterKind.RESUMING_READ,
      sleepId: waiter.wakeId,
      withdrawn: true,
      holder,
      pid,
      pair,
      maxBytes: waiter.maxBytes,
      timing: waiter.timing,
      promised: false,
      settled: false,
    })
  }

  arm(
    sleepId: number,
    handle: DirectoryHandle,
    holder: number,
    wait: SleepWait,
    pairs: readonly SleepPair[],
    onWake: WakeTty,
  ): void {
    const previous = this.byHolder.get(holder)
    if (previous) this.drop(previous)
    const sub = { sleepId, handle, holder, pairs, onWake, settled: false }
    if (wait.kind === SleepWaitKind.POLL)
      return this.install({ ...sub, kind: TtyWaiterKind.DORMANT_POLL })
    const pair = pairs[0]!
    const original =
      previous?.kind === TtyWaiterKind.RESUMING_READ &&
      previous.withdrawn &&
      previous.pid === handle.pid &&
      previous.pair === pair &&
      previous.maxBytes === wait.maxBytes
        ? previous
        : undefined
    const read: ResumingRead = {
      kind: TtyWaiterKind.RESUMING_READ,
      holder,
      pid: handle.pid,
      sleepId,
      pair,
      maxBytes: wait.maxBytes,
      timing: original?.timing ?? new ReadTiming(),
      hungUp: original?.hungUp,
      promised: false,
      settled: false,
    }
    this.install({ ...sub, kind: TtyWaiterKind.DORMANT_READ, read })
  }

  retry(holder: number, sleepId: number): ResumingRead | undefined {
    const entry = this.byHolder.get(holder)
    if (entry?.kind !== TtyWaiterKind.RESUMING_READ) return
    if (entry.sleepId === sleepId || (entry.withdrawn && sleepId === WITHDRAWN_READ)) return entry
  }

  wake(sleepId: number): void {
    const entry = this.byId.get(sleepId)
    if (!entry || entry.settled || entry.kind === TtyWaiterKind.RESUMING_READ) return
    if (entry.kind === TtyWaiterKind.DORMANT_POLL) {
      // Retain only the adoption identity until grant or cancellation. No live interests remain.
      for (const pair of entry.pairs) remove(pair, entry)
      return
    }
    this.drop(entry)
    this.install(entry.read)
  }

  adopt(sleepId: number, holder: number, newHolder: number): boolean {
    const entry = this.byId.get(sleepId)
    if (!entry || entry.holder !== holder || this.byHolder.has(newHolder)) return false
    if (entry.kind === TtyWaiterKind.DORMANT_POLL && entry.settled) {
      this.drop(entry)
      return true
    }
    if (entry.kind !== TtyWaiterKind.RESUMING_READ || entry.withdrawn) return false
    this.byHolder.delete(holder)
    entry.holder = newHolder
    this.byHolder.set(newHolder, entry)
    return true
  }

  cancel(sleepId: number): void {
    const entry = this.byId.get(sleepId)
    if (entry) this.drop(entry)
  }

  release(holder: number, endpointId?: number): void {
    const entry = this.byHolder.get(holder)
    if (!entry) return
    if (endpointId === undefined) return this.drop(entry)
    if (entry.kind === TtyWaiterKind.RESUMING_READ) {
      if (entry.pair.slaveEndpointId === endpointId) this.drop(entry)
      return
    }
    if (entry.pairs.some((pair) => pair.slaveEndpointId === endpointId)) this.drop(entry)
  }

  clear(): void {
    this.byHolder.clear()
    this.byId.clear()
  }
}

interface TtyReply {
  readonly park: TtyParkContext
  readonly result: number
  readonly payload: Uint8Array | undefined
}

/** Keep successful calls claimed until the terminal publishes their effects.
 * A guest can poll from another thread as soon as its reply is visible. */
export class TtyReplies {
  private pending: TtyReply[] = []

  add(park: TtyParkContext, result: number, payload?: Uint8Array): void {
    this.pending.push({ park, result, payload })
  }

  complete(): void {
    if (this.pending.length === 0) return
    // A callback can close the terminal and publish again.
    const replies = this.pending
    this.pending = []
    for (const reply of replies) reply.park.complete(reply.result, reply.payload)
  }
}
