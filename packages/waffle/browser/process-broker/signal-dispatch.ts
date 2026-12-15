import {
  directoryProcesses,
  isCollectedProcess,
  peekDirectoryJob,
  peekDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../../proc/directory.js"
import { OutcomeCell } from "../../proc/outcome.js"
import {
  requestSignal,
  wakeParkWord,
  type SignalTransport,
  SignalAction,
} from "../../proc/signals.js"
import type { ProcessSupervisor } from "../../proc/supervisor.js"
import type { ProcessJob, ProcessRecord, ProcessTable } from "../../proc/table.js"
import {
  ProcessExitKind,
  checkedKillSignal,
  ProcessErrno,
  ProcessError,
  Signal,
} from "../../proc/types.js"
import { OwnerControlType, OwnerPageType } from "../../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../../proc/owner/service.js"
import { workerProcessDirectoryId } from "../../proc/worker-client.js"
import type { OwnerRoots } from "./owner-roots.js"
import type { OwnerSignalResult } from "./process-owner.js"
import type { RootDirectories } from "./root-directories.js"

type SignalSupervisor = Pick<ProcessSupervisor, "get" | "kill" | "observeSignal">
interface Delivery {
  readonly directoryId: string | undefined
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

interface SignalHost {
  suspended(): boolean
  ready(): Promise<SignalSupervisor>
  supervisor(): SignalSupervisor | undefined
  holdJobObservation(job: number): () => void
  revoke(pid: number, directoryId?: string): void
  wakeSignalWait(pid: number, directoryId: string): void
  wake(): void
  pumpAndWatch(): void
  report(error: unknown): void
}

/** Selects and publishes all winners before handing control back to the supervisor. */
export class SignalDispatch {
  /**
   * Tagged synchronous revocation failures for signaled owner-managed processes whose
   * ProcessRecord was reaped before a racing fatal `signal-notice` arrived, bounded by root
   * lifetime and broker disposal.
   */
  private readonly removedRevocationFailures = new Map<
    number,
    { readonly rootPid: number; readonly error: unknown }
  >()
  private readonly stopTrackingRemoved: () => void
  /** Per-pid non-recycled park words (e.g. `NET_WORD_PARK`) woken on direct signals/stops. */
  private readonly parks = new Map<number, Set<Int32Array>>()
  constructor(
    private readonly options: { readonly table: ProcessTable },
    private readonly rootDirectories: Pick<
      RootDirectories,
      "entries" | "transports" | "transportFor" | "reserved" | "reservations"
    >,
    private readonly owners: Pick<OwnerRoots, "fault" | "rootKey" | "signalPid" | "signalJob">,
    private readonly host: SignalHost,
  ) {
    this.stopTrackingRemoved = options.table.onRemove((record) => this.recordRemoved(record))
  }

  states() {
    return Array.from(this.rootDirectories.transports()).flatMap((root) =>
      Array.from(directoryProcesses(root.directory)),
    )
  }
  private isDirectoryBackedJob(entry: ProcessJob): boolean {
    if (entry.shared) return true
    const leader =
      entry.leaderPid === undefined ? undefined : this.options.table.get(entry.leaderPid)
    return leader !== undefined && leader.outcome instanceof OutcomeCell
  }
  private hasProcess(pid: number): boolean {
    for (const root of this.rootDirectories.transports())
      if (peekDirectoryProcess(root.directory, pid)) return true
    const record = this.options.table.get(pid)
    if (record && !(record.outcome instanceof OutcomeCell)) return true
    const reserved = this.rootDirectories.reserved(pid)
    return reserved !== undefined && !(reserved.outcome instanceof OutcomeCell)
  }
  private hasJob(
    job: number,
    reserved: readonly { pid: number; signals: SignalTransport }[],
  ): boolean {
    if (reserved.length > 0) return true
    for (const root of this.rootDirectories.transports())
      if (peekDirectoryJob(root.directory, job)) return true
    const entry = this.options.table.job(job)
    if (entry && (!this.isDirectoryBackedJob(entry) || this.hasPlainJobMember(entry))) return true
    for (const root of this.rootDirectories.reservations())
      if (root.job === job && !this.isOwnerManagedRoot(root)) return true
    return false
  }
  private hasPlainJobMember(entry: ProcessJob): boolean {
    for (const pid of entry.members) {
      const record = this.options.table.get(pid)
      if (record && !(record.outcome instanceof OutcomeCell)) return true
    }
    return false
  }
  private isOwnerManagedRecord(record: ProcessRecord): boolean {
    return (
      record.outcome instanceof OutcomeCell &&
      record.rootPid !== undefined &&
      this.owners.rootKey(record.rootPid) !== undefined
    )
  }
  private isOwnerManagedRoot(root: { readonly pid: number; readonly outcome: unknown }): boolean {
    return root.outcome instanceof OutcomeCell && this.owners.rootKey(root.pid) !== undefined
  }
  async kill(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal)
    if (sig === 0) {
      if (this.host.suspended() || this.hasProcess(pid)) return
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
    }
    const rootPid = this.ownerRootForPid(pid)
    if (rootPid !== undefined) {
      if (sig === Signal.SIGKILL) return this.killManagedDirect(rootPid, pid)
      const directoryId = this.directoryId(rootPid)
      const result = await this.signalOwnerPid(rootPid, pid, sig)
      if (!result) return
      const supervisor = await this.reconcile([{ ...result, directoryId }], result.pids, sig, true)
      if (!supervisor || this.host.suspended()) return
      if (!result.found && !supervisor.get(pid)?.result)
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
      return
    }
    const direct = sig === Signal.SIGKILL ? this.directTarget(pid) : undefined
    if (direct) {
      this.publishDirectKill(pid, direct)
      this.runOptional(() => this.host.wake())
    }
    const supervisor = await this.host.ready()
    if (this.host.suspended()) return
    if (direct && supervisor.get(pid)) supervisor.observeSignal(pid, sig)
    else supervisor.kill(pid, sig)
  }
  async killJob(
    job: number,
    signal: number,
    reserved: readonly { pid: number; signals: SignalTransport }[] = [],
  ): Promise<void> {
    const sig = checkedKillSignal(signal)
    if (sig === 0) {
      if (this.host.suspended() || this.hasJob(job, reserved)) return
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`)
    }
    return this.dispatchJob(job, sig, reserved, true)
  }
  private recordRemoved(record: ProcessRecord): void {
    if (
      !record.revocationFailure ||
      record.rootPid === undefined ||
      record.result?.kind !== ProcessExitKind.SIGNALED ||
      !(record.outcome instanceof OutcomeCell) ||
      this.owners.rootKey(record.rootPid) === undefined
    )
      return
    this.removedRevocationFailures.set(record.pid, {
      rootPid: record.rootPid,
      error: record.revocationFailure.error,
    })
  }
  clearRoot(rootPid: number): void {
    for (const [pid, entry] of this.removedRevocationFailures)
      if (entry.rootPid === rootPid) this.removedRevocationFailures.delete(pid)
  }
  registerPark(pid: number, park: Int32Array): () => void {
    let set = this.parks.get(pid)
    if (!set) {
      set = new Set()
      this.parks.set(pid, set)
    }
    set.add(park)
    const record = this.options.table.get(pid)
    if (record) record.park = park
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.parks.get(pid)
      current?.delete(park)
      if (current && current.size === 0) this.parks.delete(pid)
      const liveRecord = this.options.table.get(pid)
      if (liveRecord && liveRecord.park === park) {
        liveRecord.park = current?.values().next().value
      }
    }
  }
  clear(): void {
    this.removedRevocationFailures.clear()
    this.parks.clear()
    this.stopTrackingRemoved()
  }
  private async dispatchJob(
    job: number,
    sig: number,
    reserved: readonly { pid: number; signals: SignalTransport }[],
    requireSupervisor: boolean,
  ): Promise<void> {
    if (this.host.suspended()) return
    const roots = this.ownerRootsForJob(job)
    const deliveries: Delivery[] = []
    const failures: unknown[] = []
    const published = new Set<number>()
    const releaseHold = roots.length > 0 ? this.host.holdJobObservation(job) : undefined
    let shouldWake = false
    try {
      // Publish disjoint non-owner targets before signaling the owner so neither the periodic pump
      // nor a fast managed worker exit can trigger revocations while plain targets lack an outcome.
      shouldWake = this.publishDirectJobTargets(job, sig, published, reserved, roots.length > 0)
      const pending = roots.map((rootPid) => this.signalOwnerJob(rootPid, job, sig))
      // One failed root cannot discard deliveries another root has already committed.
      for (const entry of await Promise.allSettled(pending)) {
        if (entry.status === "rejected") {
          failures.push(entry.reason)
          continue
        }
        if (!entry.value) continue
        deliveries.push(entry.value)
        for (const pid of entry.value.pids) published.add(pid)
      }
      if (roots.length && deliveries.length === roots.length && !this.host.suspended())
        this.publishDirectJobTargets(job, sig, published, reserved, false)
    } catch (error) {
      failures.push(error)
    } finally {
      if (releaseHold) this.runRequired(releaseHold, failures)
      if (releaseHold && !this.host.suspended()) this.runOptional(() => this.host.pumpAndWatch())
    }
    if (this.host.suspended()) return throwFailures(failures)
    await this.reconcile(deliveries, published, sig, requireSupervisor, failures, shouldWake)
  }
  private publishDirectJobTargets(
    job: number,
    sig: number,
    published: Set<number>,
    reserved: readonly { pid: number; signals: SignalTransport }[],
    skipManagedReserved: boolean,
  ): boolean {
    const direct = this.directJobTargets(job, published, reserved, skipManagedReserved)
    for (const target of direct) {
      this.publishDirectJobTarget(target.pid, target.signals, sig)
      published.add(target.pid)
    }
    return direct.length > 0
  }
  private publishDirectJobTarget(pid: number, target: SignalTransport, signal: number): void {
    if (signal === Signal.SIGKILL) return this.publishDirectKill(pid, target)
    const { transport, primary } = this.withPark(pid, target)
    const woke = publishFallbackSignal(transport, signal)
    if (woke) this.wakeParks(pid, primary)
  }
  async publishProcessSignal(
    pid: number,
    signal: number,
    captured: ProcessRecord,
  ): Promise<boolean> {
    const rootPid = captured.rootPid
    if (rootPid !== undefined && this.owners.rootKey(rootPid) !== undefined) {
      const result = await this.publishManagedPid(rootPid, pid, signal)
      return result.delivered
    }
    const supervisor = this.host.supervisor()
    if (!supervisor || supervisor.get(pid) !== captured) return false
    supervisor.kill(pid, signal)
    this.runOptional(() => this.host.wake())
    return true
  }
  /**
   * A physical stop's SIGKILL is a courtesy to a polling guest: if publishing it throws, the
   * stop reports that and goes on, so the worker is still fenced and terminated.
   */
  signalStop(pid: number): void {
    try {
      this.publishStopSignal(pid)
    } catch (error) {
      this.host.report(error)
    }
  }
  /** Publication only, as at disposal: no revocation, supervisor callback or wake. */
  private publishStopSignal(pid: number): void {
    const target =
      this.states().find((state) => state.pid === pid)?.signals ??
      this.options.table.get(pid) ??
      this.rootDirectories.reserved(pid)
    if (target) this.publishDirectKill(pid, target)
    else this.wakeParks(pid)
  }
  private publishDirectKill(pid: number, target: SignalTransport): void {
    const { transport, primary } = this.withPark(pid, target)
    requestSignalIfPresent(transport, Signal.SIGKILL)
    this.wakeParks(pid, primary)
  }
  private withPark(
    pid: number,
    target: SignalTransport,
  ): { readonly transport: SignalTransport; readonly primary: Int32Array | undefined } {
    const primary = target.park ?? this.parks.get(pid)?.values().next().value
    if (!primary || target.park === primary) return { transport: target, primary }
    return { transport: { ...target, park: primary }, primary }
  }
  private wakeParks(pid: number, skip?: Int32Array): void {
    const set = this.parks.get(pid)
    if (!set) return
    for (const park of set) {
      if (park !== skip) wakeParkWord(park)
    }
  }
  deliverManaged(pid: number, signal: number): void {
    void this.deliverManagedPid(pid, signal).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error)
    })
  }
  deliverManagedJob(job: number, signal: number): void {
    const sig = checkedKillSignal(signal)
    if (sig === 0) return
    void this.dispatchJob(job, sig, [], false).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error)
    })
  }
  revokeAndWake(pid: number, directoryId?: string): void {
    this.host.revoke(pid, directoryId)
    this.wakeParks(pid)
    this.runOptional(() => this.host.wake())
  }
  handleOwnerNotice(
    directoryId: string | undefined,
    pids: readonly number[],
    fatalPids: readonly number[],
    signal: number,
  ): void {
    const failures: unknown[] = []
    const delivery = { directoryId, pids, fatalPids }
    this.revokeDelivery(delivery, failures)
    const supervisor = this.host.suspended() ? undefined : this.host.supervisor()
    // Only the guest acknowledgement also reports failures already recorded during retirement.
    if (supervisor)
      this.observeTargetsSafely(supervisor, pids, signal, failures, (error) => failures.push(error))
    this.runOptional(() => this.host.wake())
    if (!this.host.suspended()) this.runOptional(() => this.host.pumpAndWatch())
    this.wakeDelivery(delivery)
    throwFailures(failures)
  }
  private async deliverManagedPid(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal)
    if (sig === 0) return
    const rootPid = this.ownerRootForPid(pid)
    if (rootPid === undefined) return
    await this.publishManagedPid(rootPid, pid, sig)
  }
  private async publishManagedPid(
    rootPid: number,
    pid: number,
    signal: number,
  ): Promise<OwnerSignalResult> {
    const directoryId = this.directoryId(rootPid)
    const result = await this.owners.signalPid(rootPid, pid, signal)
    await this.reconcile([{ ...result, directoryId }], result.pids, signal, false)
    return result
  }
  private observeTargets(
    supervisor: SignalSupervisor,
    pids: Iterable<number>,
    signal: number,
  ): void {
    for (const pid of pids) if (supervisor.get(pid)) supervisor.observeSignal(pid, signal)
  }
  private observeTargetsSafely(
    supervisor: SignalSupervisor,
    pids: Iterable<number>,
    signal: number,
    failures: unknown[],
    onRevocationFailure?: (error: unknown) => void,
  ): void {
    for (const pid of pids)
      this.runRequired(
        () => this.observeTarget(supervisor, pid, signal, onRevocationFailure),
        failures,
      )
  }
  private observeTarget(
    supervisor: SignalSupervisor,
    pid: number,
    signal: number,
    onFailure?: (error: unknown) => void,
  ): void {
    if (supervisor.get(pid)) {
      supervisor.observeSignal(pid, signal, onFailure)
      return
    }
    if (!onFailure) return
    const removed = this.removedRevocationFailures.get(pid)
    if (removed) onFailure(removed.error)
  }
  private runRequired(step: () => void, failures: unknown[]): void {
    try {
      step()
    } catch (error) {
      failures.push(error)
    }
  }
  private runOptional(step: () => void): void {
    try {
      step()
    } catch (error) {
      try {
        this.host.report(error)
      } catch {
        // Diagnostics are optional too. Continue reconciling the remaining targets.
      }
    }
  }
  private directTarget(pid: number): SignalTransport | undefined {
    const record = this.options.table.get(pid)
    if (record && !(record.outcome instanceof OutcomeCell)) return record
    const reserved = this.rootDirectories.reserved(pid)
    return reserved && !(reserved.outcome instanceof OutcomeCell) ? reserved : undefined
  }
  private directJobTargets(
    job: number,
    seen: ReadonlySet<number>,
    reserved: readonly { pid: number; signals: SignalTransport }[],
    skipManagedReserved: boolean,
  ): { readonly pid: number; readonly signals: SignalTransport }[] {
    const targets: { readonly pid: number; readonly signals: SignalTransport }[] = []
    const added = new Set(seen)
    for (const record of this.options.table.values()) {
      if (record.job !== job || added.has(record.pid) || this.isOwnerManagedRecord(record)) continue
      added.add(record.pid)
      targets.push({ pid: record.pid, signals: record })
    }
    for (const root of this.rootDirectories.reservations()) {
      if (root.job !== job || added.has(root.pid) || this.isOwnerManagedRoot(root)) continue
      added.add(root.pid)
      targets.push({ pid: root.pid, signals: root })
    }
    for (const entry of reserved) {
      if (added.has(entry.pid)) continue
      if (skipManagedReserved && this.ownerRootForPid(entry.pid) !== undefined) continue
      added.add(entry.pid)
      targets.push(entry)
    }
    return targets
  }
  private ownerRootForPid(pid: number): number | undefined {
    for (const [rootPid, root] of this.rootDirectories.entries()) {
      if (this.owners.rootKey(rootPid) === undefined) continue
      if (peekDirectoryProcess(root.directory, pid)) return rootPid
    }
    return undefined
  }
  private ownerRootsForJob(job: number): number[] {
    const roots: number[] = []
    for (const [rootPid, root] of this.rootDirectories.entries()) {
      if (this.owners.rootKey(rootPid) === undefined) continue
      if (peekDirectoryJob(root.directory, job)) {
        roots.push(rootPid)
        continue
      }
      if (Array.from(directoryProcesses(root.directory)).some((state) => state.job === job))
        roots.push(rootPid)
    }
    return roots
  }
  private async killManagedDirect(rootPid: number, pid: number): Promise<void> {
    const { found, pids } = this.publishManagedDirectKill(rootPid, pid)
    const supervisor = await this.host.ready()
    if (this.host.suspended()) return
    this.observeTargets(supervisor, pids, Signal.SIGKILL)
    if (!found && !supervisor.get(pid)?.result)
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`)
  }
  private publishManagedDirectKill(
    rootPid: number,
    pid: number,
  ): { readonly found: boolean; readonly pids: readonly number[] } {
    const root = this.rootDirectories.transportFor(rootPid)
    const state = root ? this.findDirectoryState(root.directory, pid) : undefined
    if (!root || !state) return { found: false, pids: [] }
    this.publishDirectKill(pid, state.signals)
    const swept: number[] = []
    settleDirectoryJobLifetimes(root.directory, swept)
    const directoryId = workerProcessDirectoryId(root)
    const pids: number[] = [pid]
    this.host.revoke(pid, directoryId)
    for (const sweptPid of swept) {
      this.host.revoke(sweptPid, directoryId)
      this.wakeParks(sweptPid)
      if (sweptPid !== pid) pids.push(sweptPid)
    }
    this.runOptional(() => this.host.wake())
    return { found: true, pids }
  }
  private findDirectoryState(directory: SharedArrayBuffer, pid: number) {
    for (const state of directoryProcesses(directory)) if (state.pid === pid) return state
    return undefined
  }
  private async signalOwnerPid(
    rootPid: number,
    pid: number,
    signal: number,
  ): Promise<OwnerSignalResult | undefined> {
    try {
      return await this.owners.signalPid(rootPid, pid, signal)
    } catch (error) {
      if (this.host.suspended() && !this.owners.fault()) return undefined
      throw error
    }
  }
  private directoryId(rootPid: number): string | undefined {
    const root = this.rootDirectories.transportFor(rootPid)
    return root ? workerProcessDirectoryId(root) : undefined
  }
  private async signalOwnerJob(
    rootPid: number,
    job: number,
    signal: number,
  ): Promise<Delivery | undefined> {
    const directoryId = this.directoryId(rootPid)
    try {
      const result = await this.owners.signalJob(rootPid, job, signal)
      return { ...result, directoryId }
    } catch (error) {
      if (this.host.suspended() && !this.owners.fault()) return undefined
      throw error
    }
  }
  private revokeDelivery(delivery: Delivery, failures: unknown[]): void {
    for (const pid of delivery.fatalPids)
      this.runRequired(() => this.host.revoke(pid, delivery.directoryId), failures)
  }
  private wakeDelivery({ directoryId, pids }: Delivery): void {
    if (directoryId === undefined || this.host.suspended()) return
    for (const pid of pids) this.runOptional(() => this.host.wakeSignalWait(pid, directoryId))
  }
  private async reconcile(
    deliveries: readonly Delivery[],
    published: Iterable<number>,
    signal: number,
    requireSupervisor: boolean,
    failures: unknown[] = [],
    direct = false,
  ): Promise<SignalSupervisor | undefined> {
    for (const delivery of deliveries) this.revokeDelivery(delivery, failures)
    if (direct || deliveries.length) this.runOptional(() => this.host.wake())
    let supervisor: SignalSupervisor | undefined
    try {
      supervisor = requireSupervisor ? await this.host.ready() : this.host.supervisor()
      if (supervisor && !this.host.suspended())
        this.observeTargetsSafely(supervisor, published, signal, failures)
    } catch (error) {
      failures.push(error)
    }
    for (const delivery of deliveries) this.wakeDelivery(delivery)
    throwFailures(failures)
    return supervisor
  }
}

function throwFailures(failures: readonly unknown[]): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, "Host signal reconciliation failed")
}

/** Non-owner fallback for plain records and unattached reservations outside any owner root. */
function publishFallbackSignal(target: SignalTransport, signal: number): boolean {
  try {
    const result = requestSignal(target, signal)
    return result.action === SignalAction.DEFAULT || result.action === SignalAction.HANDLED
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

/** Direct SIGKILL helper for stop, command stop, and runtime suspension paths. */
export function requestSignalIfPresent(
  target: SignalTransport,
  signal: typeof Signal.SIGKILL,
): void {
  try {
    requestSignal(target, signal)
  } catch (error) {
    // Captured members can be collected after enumeration. Their vanished authority
    // must not prevent signalling/fencing the remaining consumers of a job or runtime.
    if (!isCollectedProcess(error)) throw error
  }
}

export interface OwnerEventForwarderHost {
  readonly isFaulted: () => unknown
  readonly isDisposed: () => boolean
  readonly nextId: () => number
  readonly post: (message: OwnerControlMessage) => void
  readonly postQuietly: (message: OwnerControlMessage) => void
  readonly onEpollSignalWake?: (root: number, pid: number, signal: number) => Promise<void> | void
  readonly onEpollTtyWake?: (root: number, slot: number) => void
}

const WASI_EIO = 29

/** Page-side `signalfd` mask commit and `epoll` signal/TTY wake bridge for `ProcessOwnerHost`. */
export class OwnerEventForwarder {
  readonly pendingSignalfdMasks = new Map<
    number,
    { readonly resolve: () => void; readonly reject: (error: unknown) => void }
  >()

  constructor(private readonly host: OwnerEventForwarderHost) {}

  setSignalfdMask(ofdId: bigint, mask: bigint): Promise<void> {
    const fault = this.host.isFaulted()
    if (fault) return Promise.reject(fault)
    if (this.host.isDisposed()) {
      return Promise.reject(new ProcessError(WASI_EIO, "process owner is disposed"))
    }
    const id = this.host.nextId()
    return new Promise<void>((resolve, reject) => {
      this.pendingSignalfdMasks.set(id, { resolve, reject })
      try {
        this.host.post({ type: OwnerControlType.SIGNALFD_SET_MASK, id, ofdId, mask })
      } catch (error) {
        this.pendingSignalfdMasks.delete(id)
        reject(error)
      }
    })
  }

  deleteSignalfdMask(ofdId: bigint): void {
    this.host.postQuietly({ type: OwnerControlType.SIGNALFD_DELETE_MASK, ofdId })
  }

  watchEpollSignal(pid: number, watching: boolean): Promise<void> {
    if (!watching) {
      this.host.postQuietly({ type: OwnerControlType.EPOLL_WATCH_SIGNAL, pid, watching: false })
      return Promise.resolve()
    }
    return this.askAck((id) => ({
      type: OwnerControlType.EPOLL_WATCH_SIGNAL,
      id,
      pid,
      watching: true,
    }))
  }

  watchEpollTty(watching: boolean): Promise<void> {
    if (!watching) {
      this.host.postQuietly({ type: OwnerControlType.EPOLL_WATCH_TTY, watching: false })
      return Promise.resolve()
    }
    return this.askAck((id) => ({
      type: OwnerControlType.EPOLL_WATCH_TTY,
      id,
      watching: true,
    }))
  }

  private askAck(build: (id: number) => OwnerControlMessage): Promise<void> {
    const fault = this.host.isFaulted()
    if (fault) return Promise.reject(fault)
    if (this.host.isDisposed()) {
      return Promise.reject(new ProcessError(WASI_EIO, "process owner is disposed"))
    }
    const id = this.host.nextId()
    return new Promise<void>((resolve, reject) => {
      this.pendingSignalfdMasks.set(id, { resolve, reject })
      try {
        this.host.post(build(id))
      } catch (error) {
        this.pendingSignalfdMasks.delete(id)
        reject(error)
      }
    })
  }

  dropUnsentSignalfdMask(id: number): void {
    const pending = this.pendingSignalfdMasks.get(id)
    if (!pending) return
    this.pendingSignalfdMasks.delete(id)
    pending.reject(new ProcessError(ProcessErrno.SRCH, "signalfd mask update was not sent"))
  }

  handlePageMessage(
    message: Extract<
      OwnerPageMessage,
      | { readonly type: typeof OwnerPageType.SIGNALFD_MASK_ACK }
      | { readonly type: typeof OwnerPageType.EPOLL_SIGNAL_WAKE }
      | { readonly type: typeof OwnerPageType.EPOLL_TTY_WAKE }
    >,
  ): void {
    if (message.type === OwnerPageType.SIGNALFD_MASK_ACK) {
      const pending = this.pendingSignalfdMasks.get(message.id)
      if (!pending) return
      this.pendingSignalfdMasks.delete(message.id)
      pending.resolve()
      return
    }
    if (message.type === OwnerPageType.EPOLL_TTY_WAKE) {
      this.host.onEpollTtyWake?.(message.root, message.slot)
      return
    }
    const ack = message.ack
    const done = Promise.resolve()
      .then(() => this.host.onEpollSignalWake?.(message.root, message.pid, message.signal))
      .catch(() => {})
    if (ack === undefined) return
    void done.finally(() => {
      if (!this.host.isFaulted() && !this.host.isDisposed()) {
        this.host.postQuietly({ type: OwnerControlType.EPOLL_SIGNAL_ACK, id: ack })
      }
    })
  }
}
