import { PipeDirection } from "../../core/slot-kind.js"
import {
  EP_PRIVATE_BITS,
  EPOLL_CREATE_KNOWN_FLAGS,
  EPOLL_ERR_HUP_EVENTS,
  EPOLL_EVENT_BYTES,
  EPOLL_EVENT_DATA_OFFSET,
  EPOLL_EXCLUSIVE_ALLOWED,
  EPOLL_IN_EVENTS,
  EPOLL_MAX_ITEMS_PER_INSTANCE,
  EPOLL_MAX_NESTS,
  EPOLL_MAX_TOTAL_WATCHES,
  EPOLL_MAX_VALID_EVENTS,
  EPOLL_OUT_EVENTS,
  EpollCtlOp,
  EpollEventFlag,
} from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import type { PipeEpollReadiness } from "../../proc/pipe/epoll.js"
import { ttyEpollState, type TtyTableView } from "../../proc/tty/table.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ContextKey } from "../types.js"
import type { PipeRelayTarget } from "../worker/pipe-ring-relay.js"
import {
  readSocketEpollSlot,
  SOCKET_EPOLL_SLAB_SLOTS,
  type SocketEpollWakeEntry,
  type SocketEpollWatchResult,
} from "./socket-epoll-slab.js"
import { wakeEventWaiters, type EventWaitToken } from "./event-waits.js"
import { eventfdPollMask } from "./eventfd.js"
import type { CanonicalOfd, ProcessFdTable } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import { awaitSignalfdMaskStable } from "./signalfd.js"
import { timerfdPollMask } from "./timerfd.js"

/** Caller identity supplied when evaluating `epoll_pwait` or `poll(epfd)`. */
export interface EpollCaller {
  readonly pid: number
  readonly contextKey: ContextKey
  readonly isMainClaim: boolean
}

/** One delivered `struct epoll_event` entry (`events: u32`, `data: u64`). */
export interface EpollDeliveredEvent {
  readonly events: number
  readonly data: bigint
}

/** Single interest-table entry owned by one `EpollState`, keyed by `"${targetOfd.id}:${targetFd}"`. */
export interface EpItem {
  readonly key: string
  readonly owner: EpollState
  readonly ownerOfd: CanonicalOfd
  readonly targetOfd: CanonicalOfd
  readonly targetFd: number
  events: number
  data: bigint
  forceReport: boolean
  lastInSeq: number
  lastOutSeq: number
  lastErrHupSeq: number
  lastObservedReadySeq: number
  hasObservedReadySeq: boolean
  readonly registeredPid: number
  registeredQueued: boolean
  matchedSignalSeq: number
}

/** Kernel-owned state attached to a `CanonicalOfd` with `kind === OfdResourceKind.EPOLL`. */
export interface EpollState {
  readonly items: Map<string, EpItem>
  readonly waiterTokens: Set<EventWaitToken>
  inEventSeq: number
  closed: boolean
}

interface TargetObservation {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
  readonly callerFiltered?: boolean
}

interface NestedObservation {
  readonly ready: boolean
  readonly inEventSeq: number
  readonly callerFiltered: boolean
}

interface EvaluatedHit {
  readonly item: EpItem
  readonly revents: number
  readonly obs: TargetObservation
}

interface SocketWatchRecord {
  readonly slotIndex: number
  readonly endpointId: number
  readonly ofd: CanonicalOfd
}

/** Narrow pipe-relay interface used by `EpollRegistry` for direct pipes & FIFOs. */
interface EpollPipeRelay {
  watchPipeEpoll(
    watchId: bigint,
    targets: readonly PipeRelayTarget[],
    onWake: (mask: number) => void,
    hideHangup?: () => boolean,
  ): Promise<boolean>
  unwatchPipeEpoll(watchId: bigint): void
  readPipeEpoll(watchId: bigint, hideHangup: boolean): PipeEpollReadiness | undefined
}

/** Host hooks bridging `EpollRegistry` inside `waffle-fs` to `waffle-net`, `ProcessOwner`, and `TtyTable`. */
export interface EpollHostHooks {
  watchSocket?(
    endpointId: number,
    slotIndex: number,
    needsSlab: boolean,
  ): Promise<SocketEpollWatchResult>
  unwatchSocket?(endpointId: number, slotIndex: number): Promise<void>
  watchSignal?(pid: number, watching: boolean): Promise<void> | void
  watchTty?(watching: boolean): Promise<void> | void
  readPendingSignals?(pid: number): bigint
  readonly pipeRelay?: EpollPipeRelay | undefined
  readonly ttyTables?: ReadonlyMap<ContextKey, TtyTableView> | undefined
}

/** Validate `epoll_create1(flags)` and allocate an empty `EpollState`. */
export function createEpollState(flags: number): EpollState {
  if (!Number.isInteger(flags) || (flags & ~EPOLL_CREATE_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid epoll_create1 flags ${flags}`)
  }
  return {
    items: new Map(),
    waiterTokens: new Set(),
    inEventSeq: 0,
    closed: false,
  }
}

function epollItemKey(targetOfdId: bigint, targetFd: number): string {
  return `${targetOfdId}:${targetFd}`
}

function isPollableTarget(ofd: CanonicalOfd): boolean {
  const kind = ofd.resource.kind
  if (kind === OfdResourceKind.VFS || kind === OfdResourceKind.DEVICE) return false
  return true
}

function pollMaskToEpollMask(mask: number): number {
  let out =
    mask &
    (EpollEventFlag.EPOLLIN |
      EpollEventFlag.EPOLLPRI |
      EpollEventFlag.EPOLLOUT |
      EpollEventFlag.EPOLLERR |
      EpollEventFlag.EPOLLHUP |
      EpollEventFlag.EPOLLRDHUP)
  if ((mask & PollEvent.POLLIN) !== 0) out |= EpollEventFlag.EPOLLRDNORM
  if ((mask & PollEvent.POLLOUT) !== 0) out |= EpollEventFlag.EPOLLWRNORM
  return out >>> 0
}

function relevantSeqSignature(revents: number, obs: TargetObservation): number {
  let hash = (revents ^ 0x517c_c1b7) | 0
  if ((revents & EPOLL_IN_EVENTS) !== 0) {
    hash = Math.imul(hash ^ (obs.inSeq | 0), 0x0100_0193)
  }
  if ((revents & EPOLL_OUT_EVENTS) !== 0) {
    hash = Math.imul(hash ^ (obs.outSeq | 0), 0x0100_0193)
  }
  if ((revents & EPOLL_ERR_HUP_EVENTS) !== 0) {
    hash = Math.imul(hash ^ (obs.errHupSeq | 0), 0x0100_0193)
  }
  return hash | 0
}

function edgeTriggeredMatches(item: EpItem, revents: number, obs: TargetObservation): boolean {
  if (item.forceReport) return true
  if ((revents & EPOLL_IN_EVENTS) !== 0 && obs.inSeq !== item.lastInSeq) return true
  if ((revents & EPOLL_OUT_EVENTS) !== 0 && obs.outSeq !== item.lastOutSeq) return true
  if ((revents & EPOLL_ERR_HUP_EVENTS) !== 0 && obs.errHupSeq !== item.lastErrHupSeq) return true
  return false
}

function computeDownDepth(
  node: EpollState,
  forbidden: EpollState,
  memo: Map<EpollState, number>,
): number {
  if (node === forbidden) return -1
  const cached = memo.get(node)
  if (cached !== undefined) return cached
  let best = 0
  for (const item of node.items.values()) {
    if (item.targetOfd.resource.kind !== OfdResourceKind.EPOLL) continue
    const childDepth = computeDownDepth(item.targetOfd.resource.state, forbidden, memo)
    if (childDepth < 0) return -1
    if (childDepth + 1 > best) best = childDepth + 1
  }
  memo.set(node, best)
  return best
}

function computeUpDepth(ofd: CanonicalOfd, memo: Map<EpollState, number>): number {
  if (ofd.resource.kind !== OfdResourceKind.EPOLL) return 0
  const ep = ofd.resource.state
  const cached = memo.get(ep)
  if (cached !== undefined) return cached
  let best = 0
  for (const watcher of ofd.epollWatchers) {
    const parentDepth = computeUpDepth(watcher.ownerOfd, memo)
    if (parentDepth + 1 > best) best = parentDepth + 1
  }
  memo.set(ep, best)
  return best
}

function encodeDeliveredEvents(
  delivered: readonly EpollDeliveredEvent[],
  target: Uint8Array,
): number {
  const bytes = delivered.length * EPOLL_EVENT_BYTES
  if (bytes === 0) return 0
  const dv = new DataView(target.buffer, target.byteOffset, bytes)
  for (let i = 0; i < delivered.length; i++) {
    const ev = delivered[i]!
    const off = i * EPOLL_EVENT_BYTES
    dv.setUint32(off, ev.events >>> 0, true)
    dv.setUint32(off + 4, 0, true)
    dv.setBigUint64(off + EPOLL_EVENT_DATA_OFFSET, ev.data, true)
  }
  return bytes
}

function buildPipeRelayTargets(
  ofd: CanonicalOfd,
  fds: ProcessFdTable,
): readonly PipeRelayTarget[] | undefined {
  if (ofd.resource.kind !== OfdResourceKind.PIPE_END) return undefined
  const fifo = fds.heldFifo(ofd)
  if (fifo) {
    const targets: PipeRelayTarget[] = []
    for (const direction of [PipeDirection.READ, PipeDirection.WRITE] as const) {
      const ring = fifo.fifo.ring(direction)
      if (!ring) continue
      targets.push({
        ring,
        direction,
        user: fifo.fifo.mappingUser,
        adopted: true,
        writerOpen: () => fifo.fifo.node.present(PipeDirection.WRITE),
      })
    }
    return targets.length > 0 ? targets : undefined
  }
  const held = fds.heldRing(ofd)
  if (!held) return undefined
  return [
    {
      ring: held.ring,
      direction: ofd.resource.direction,
      user: held.holdId,
      installer: held.installer,
    },
  ]
}

function validateExclusiveRules(
  op: number,
  rawEvents: number,
  targetOfd: CanonicalOfd,
  existing: EpItem | undefined,
): void {
  const hasExclusive = (rawEvents & EpollEventFlag.EPOLLEXCLUSIVE) !== 0
  if (op === EpollCtlOp.MOD) {
    if (
      hasExclusive ||
      (existing !== undefined && (existing.events & EpollEventFlag.EPOLLEXCLUSIVE) !== 0)
    ) {
      throw new VfsErrnoError(Errno.EINVAL, "EPOLLEXCLUSIVE is not allowed on EPOLL_CTL_MOD")
    }
    return
  }
  if (!hasExclusive) return
  if (targetOfd.resource.kind === OfdResourceKind.EPOLL) {
    throw new VfsErrnoError(Errno.EINVAL, "EPOLLEXCLUSIVE is not allowed on nested epoll")
  }
  if ((rawEvents & ~EPOLL_EXCLUSIVE_ALLOWED) >>> 0 !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid event flags combined with EPOLLEXCLUSIVE")
  }
}

/**
 * Kernel-wide `epoll` registry owned by `waffle-fs`: manages global watch caps, lazy socket slab
 * slot allocation & per-OFD transition serialization, pipe/TTY/signal reverse indexes, bounded
 * `O(|V| + |E|)` DAG evaluation, and canonical `finalizeOfdOnce` cleanup.
 */
export class EpollRegistry {
  private totalWatches = 0
  private readonly freeSocketSlots: number[]
  private readonly socketWatchByOfd = new Map<bigint, SocketWatchRecord>()
  private readonly socketOfdBySlot = new Map<number, CanonicalOfd>()
  private readonly socketChains = new Map<bigint, Promise<void>>()
  private socketSlabWords: Int32Array | undefined
  private readonly pipeWatchPromises = new Map<bigint, Promise<void>>()
  private readonly pendingPipeAdds = new Map<bigint, number>()
  private readonly signalItemsByPid = new Map<number, Set<EpItem>>()
  private readonly pendingSignalAdds = new Map<number, number>()
  private readonly activeSignalWatchPids = new Set<number>()
  private readonly signalWatchChains = new Map<number, Promise<void>>()
  private readonly ttyWatchedOfds = new Set<CanonicalOfd>()
  private readonly ttyOfdContext = new Map<bigint, ContextKey>()
  private pendingTtyAdds = 0
  private activeTtyWatch = false
  private ttyWatchChain: Promise<void> | undefined
  private readonly releaseHook = (ofd: CanonicalOfd) => {
    this.releaseOfd(ofd)
  }

  constructor(private readonly host: EpollHostHooks = {}) {
    this.freeSocketSlots = Array.from(
      { length: SOCKET_EPOLL_SLAB_SLOTS },
      (_, index) => SOCKET_EPOLL_SLAB_SLOTS - 1 - index,
    )
  }

  /** Total active `EpItem` entries across all live epoll instances. */
  get watchCount(): number {
    return this.totalWatches
  }

  /** Number of currently allocated 24B `SocketEpollSlab` slots. */
  get activeSocketSlotCount(): number {
    return SOCKET_EPOLL_SLAB_SLOTS - this.freeSocketSlots.length
  }

  /** Attach release hook to a newly constructed `EPOLL` OFD. */
  bindEpollOfd(ofd: CanonicalOfd): void {
    ofd.onEpollRelease = this.releaseHook
  }

  /**
   * Canonical `epoll_ctl(epfd, op, targetFd, events, data)` enforcing the exact R3-final
   * validation order (steps 3..10), per-OFD serialized external watch transitions, and wakeups.
   */
  async ctl(params: {
    readonly epOfd: CanonicalOfd
    readonly targetOfd: CanonicalOfd
    readonly targetFd: number
    readonly op: number
    readonly rawEvents: number
    readonly data: bigint
    readonly caller: EpollCaller
    readonly fds: ProcessFdTable
    readonly isStillValid?: () => boolean
  }): Promise<void> {
    const { epOfd, targetOfd, targetFd, op, rawEvents, data, caller, fds, isStillValid } = params
    // Step 3: non-pollable targets -> EPERM (before self-add / non-epoll epfd).
    if (!isPollableTarget(targetOfd)) {
      throw new VfsErrnoError(
        Errno.EPERM,
        `Target descriptor kind ${targetOfd.resource.kind} is not pollable`,
      )
    }
    // Step 4: self-add or non-epoll epfd -> EINVAL.
    if (epOfd === targetOfd || epOfd.resource.kind !== OfdResourceKind.EPOLL) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid epoll descriptor or self-registration")
    }
    // Step 5: valid op -> EINVAL.
    if (op !== EpollCtlOp.ADD && op !== EpollCtlOp.DEL && op !== EpollCtlOp.MOD) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid epoll_ctl operation ${op}`)
    }
    const ep = epOfd.resource.state
    const key = epollItemKey(targetOfd.id, targetFd)
    const existing = ep.items.get(key)
    const unsignedEvents = rawEvents >>> 0

    if (op === EpollCtlOp.DEL) {
      if (!existing) throw new VfsErrnoError(Errno.ENOENT, "Descriptor is not registered in epoll")
      this.removeItem(existing)
      return
    }

    // Step 6: EPOLLEXCLUSIVE validation.
    validateExclusiveRules(op, unsignedEvents, targetOfd, existing)

    if (op === EpollCtlOp.MOD) {
      if (!existing) throw new VfsErrnoError(Errno.ENOENT, "Descriptor is not registered in epoll")
      await this.modifyItem(epOfd, existing, unsignedEvents, data, caller)
      return
    }

    // Step 7: ADD duplicate check (BEFORE capacity caps!) then 4,096 / 16,384 caps -> ENOSPC.
    if (existing) throw new VfsErrnoError(Errno.EEXIST, "Descriptor is already registered in epoll")
    if (
      ep.items.size >= EPOLL_MAX_ITEMS_PER_INSTANCE ||
      this.totalWatches >= EPOLL_MAX_TOTAL_WATCHES
    ) {
      throw new VfsErrnoError(Errno.ENOSPC, "Epoll watch limit exceeded")
    }
    // Step 9: nested epoll cycle & depth-4 check -> ELOOP.
    if (targetOfd.resource.kind === OfdResourceKind.EPOLL) {
      this.assertNestingAllowed(epOfd, ep, targetOfd.resource.state)
    }

    await this.addItem(
      epOfd,
      ep,
      targetOfd,
      targetFd,
      key,
      unsignedEvents,
      data,
      caller,
      fds,
      isStillValid,
    )
  }

  /**
   * Single unified bounded evaluator for BOTH `epoll_pwait` (`consume = true`) and non-consuming
   * `poll(epfd)` (`consume = false`). Writes `count * 16 B` directly into `payloadTarget` when
   * supplied (single-payload reply, zero continuation framing).
   */
  evaluate(
    ep: EpollState,
    caller: EpollCaller,
    maxevents: number,
    consume: boolean,
    payloadTarget?: Uint8Array,
  ): { readonly events: EpollDeliveredEvent[]; readonly payloadBytes: number } {
    if (
      consume &&
      (!Number.isInteger(maxevents) || maxevents <= 0 || maxevents > EPOLL_MAX_VALID_EVENTS)
    ) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid epoll_pwait maxevents ${maxevents}`)
    }
    const targetCache = new Map<CanonicalOfd, TargetObservation>()
    const nestedCache = new Map<EpollState, NestedObservation>()
    if (!consume) {
      const nested = this.evalNested(ep, caller, targetCache, nestedCache)
      const events = nested.ready ? [{ events: EpollEventFlag.EPOLLIN, data: 0n }] : []
      return { events, payloadBytes: 0 }
    }
    const limit = Math.min(maxevents, ep.items.size)
    if (limit === 0) return { events: [], payloadBytes: 0 }

    const hits: EvaluatedHit[] = []
    for (const item of ep.items.values()) {
      if (hits.length >= limit) break
      const hit = this.evaluateItem(item, caller, targetCache, nestedCache)
      if (!hit) continue
      hits.push(hit)
    }
    if (hits.length === 0) return { events: [], payloadBytes: 0 }

    const delivered: EpollDeliveredEvent[] = []
    // Safe single-pass collect-then-rotate: mutate `ep.items` ONLY after iteration completes.
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i]!
      this.commitDeliveredHit(ep, hit)
      delivered.push({ events: hit.revents, data: hit.item.data })
    }
    const payloadBytes = payloadTarget ? encodeDeliveredEvents(delivered, payloadTarget) : 0
    return { events: delivered, payloadBytes }
  }

  /** Notify epoll watchers of an in-kernel `eventfd`/`timerfd`/`pipe` transition on `ofd`. */
  notifyOfd(ofd: CanonicalOfd, mask: number): void {
    if (ofd.epollWatchers.size === 0) return
    this.propagateWake(ofd, mask, new Set())
  }

  /** Apply a coalesced batch of socket-epoll readiness wakes from `waffle-net`. */
  notifySocketWakes(entries: readonly SocketEpollWakeEntry[]): void {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const ofd = this.socketOfdBySlot.get(entry.slotIndex)
      if (!ofd || ofd.epollWatchers.size === 0) continue
      this.propagateWake(ofd, entry.mask, new Set())
    }
  }

  /**
   * Deliver a `(pid, signo)` signal publication hint: updates ONLY `signalfd` `EpItem`s registered
   * on `pid` whose committed `sfd.mask` contains `signo`, so unrelated signal `B` NEVER advances
   * an `A`-only `signalfd` watch or parent `epoll` edge.
   */
  notifySignalPublished(pid: number, signo: number): void {
    if (signo < 1 || signo > 64) return
    const items = this.signalItemsByPid.get(pid)
    if (!items || items.size === 0) return
    const bit = 1n << BigInt(signo - 1)
    const visited = new Set<EpollState>()
    for (const item of Array.from(items)) {
      if (item.targetOfd.resource.kind !== OfdResourceKind.SIGNALFD) continue
      if ((item.targetOfd.resource.state.mask & bit) === 0n) continue
      item.registeredQueued = true
      item.matchedSignalSeq = (item.matchedSignalSeq + 1) | 0
      this.wakeOwnerIfMatches(item, PollEvent.POLLIN, visited)
    }
  }

  /** Handle a committed `signalfd` mask replacement on `ofd`: refresh `registeredQueued` and wake if ready. */
  notifySignalfdMaskChanged(ofd: CanonicalOfd, mask: bigint): void {
    if (ofd.epollWatchers.size === 0) return
    const visited = new Set<EpollState>()
    for (const item of Array.from(ofd.epollWatchers)) {
      const matching = (this.readPending(item.registeredPid) & mask) !== 0n
      item.registeredQueued = matching
      if (!matching) continue
      item.matchedSignalSeq = (item.matchedSignalSeq + 1) | 0
      this.wakeOwnerIfMatches(item, PollEvent.POLLIN, visited)
    }
  }

  /** Deliver a TTY transition hint from `ProcessOwner` to all epoll-watched TTY OFDs. */
  notifyTtyTransition(): void {
    if (this.ttyWatchedOfds.size === 0) return
    const visited = new Set<EpollState>()
    for (const ofd of Array.from(this.ttyWatchedOfds)) {
      this.propagateWake(
        ofd,
        PollEvent.POLLIN | PollEvent.POLLOUT | PollEvent.POLLERR | PollEvent.POLLHUP,
        visited,
      )
    }
  }

  /**
   * Collect any in-flight `signalfd` `maskUpdating` promises reachable from `ep` (including nested
   * epolls). Returns `undefined` on the fast path with zero allocations when all masks are stable.
   */
  collectPendingSignalfdUpdates(ep: EpollState): Promise<void>[] | undefined {
    let pending: Promise<void>[] | undefined
    let visited: Set<EpollState> | undefined
    const walk = (node: EpollState): void => {
      for (const item of node.items.values()) {
        const res = item.targetOfd.resource
        if (res.kind === OfdResourceKind.SIGNALFD && res.state.maskUpdating) {
          pending ??= []
          pending.push(res.state.maskUpdating)
          continue
        }
        if (res.kind !== OfdResourceKind.EPOLL) continue
        visited ??= new Set([ep])
        if (visited.has(res.state)) continue
        visited.add(res.state)
        walk(res.state)
      }
    }
    walk(ep)
    return pending
  }

  /** Retire `signalfd` registration tracking when `registeredPid` exits. */
  retireProcessSignals(pid: number): void {
    const items = this.signalItemsByPid.get(pid)
    if (!items) return
    for (const item of items) {
      item.registeredQueued = false
    }
    this.signalItemsByPid.delete(pid)
    void this.scheduleSignalUnwatch(pid)
  }

  /** Canonical `finalizeOfdOnce` teardown hook for ANY `OfdResourceKind`. */
  releaseOfd(ofd: CanonicalOfd): void {
    for (const item of Array.from(ofd.epollWatchers)) {
      this.unlinkItem(item)
    }
    this.maybeUnwatchExternal(ofd)

    if (ofd.resource.kind !== OfdResourceKind.EPOLL) return
    const ep = ofd.resource.state
    if (ep.closed) return
    ep.closed = true
    wakeEventWaiters(ep.waiterTokens)
    ep.waiterTokens.clear()
    for (const item of Array.from(ep.items.values())) {
      this.unlinkItem(item)
      this.maybeUnwatchExternal(item.targetOfd)
    }
  }

  private assertNestingAllowed(epOfd: CanonicalOfd, ep: EpollState, targetEp: EpollState): void {
    const down = computeDownDepth(targetEp, ep, new Map())
    if (down < 0) {
      throw new VfsErrnoError(Errno.ELOOP, "Epoll nesting cycle detected")
    }
    const up = computeUpDepth(epOfd, new Map())
    if (down + 1 + up > EPOLL_MAX_NESTS) {
      throw new VfsErrnoError(Errno.ELOOP, `Epoll nesting depth exceeds ${EPOLL_MAX_NESTS}`)
    }
  }

  private async addItem(
    epOfd: CanonicalOfd,
    ep: EpollState,
    targetOfd: CanonicalOfd,
    targetFd: number,
    key: string,
    rawEvents: number,
    data: bigint,
    caller: EpollCaller,
    fds: ProcessFdTable,
    isStillValid: (() => boolean) | undefined,
  ): Promise<void> {
    const kind = targetOfd.resource.kind
    const needsAsyncAttach =
      kind === OfdResourceKind.SOCKET_END ||
      kind === OfdResourceKind.PIPE_END ||
      kind === OfdResourceKind.SIGNALFD ||
      kind === OfdResourceKind.TTY
    if (needsAsyncAttach) {
      epOfd.pinIo()
      targetOfd.pinIo()
    }
    let trackedPipe = false
    let trackedSignal = false
    let trackedTty = false
    let committed = false
    try {
      if (kind === OfdResourceKind.SIGNALFD) {
        trackedSignal = true
        this.adjustPendingCount(this.pendingSignalAdds, caller.pid, 1)
        await awaitSignalfdMaskStable(targetOfd.resource.state)
        await this.ensureSignalWatch(caller.pid)
      } else if (kind === OfdResourceKind.SOCKET_END) {
        await this.ensureSocketWatch(targetOfd)
      } else if (kind === OfdResourceKind.PIPE_END) {
        trackedPipe = true
        this.adjustPendingCount(this.pendingPipeAdds, targetOfd.id, 1)
        await this.ensurePipeWatch(targetOfd, fds)
      } else if (kind === OfdResourceKind.TTY) {
        trackedTty = true
        this.pendingTtyAdds++
        await this.ensureTtyWatch()
      }

      // Revalidate attachment, OFD liveness, duplicate, nesting, and caps after any await.
      if (isStillValid && !isStillValid()) {
        throw new VfsErrnoError(Errno.EBADF, "Caller lane detached during epoll_ctl")
      }
      if (epOfd.isClosed || targetOfd.isClosed || ep.closed) {
        throw new VfsErrnoError(Errno.EBADF, "Descriptor closed during epoll_ctl")
      }
      if (ep.items.has(key)) {
        throw new VfsErrnoError(Errno.EEXIST, "Descriptor is already registered in epoll")
      }
      if (
        ep.items.size >= EPOLL_MAX_ITEMS_PER_INSTANCE ||
        this.totalWatches >= EPOLL_MAX_TOTAL_WATCHES
      ) {
        throw new VfsErrnoError(Errno.ENOSPC, "Epoll watch limit exceeded")
      }
      if (kind === OfdResourceKind.EPOLL) {
        this.assertNestingAllowed(epOfd, ep, targetOfd.resource.state)
      }

      this.commitAddedItem(epOfd, ep, targetOfd, targetFd, key, rawEvents, data, caller)
      committed = true
    } finally {
      if (trackedPipe) this.adjustPendingCount(this.pendingPipeAdds, targetOfd.id, -1)
      if (trackedSignal) this.adjustPendingCount(this.pendingSignalAdds, caller.pid, -1)
      if (trackedTty) this.pendingTtyAdds = Math.max(0, this.pendingTtyAdds - 1)
      if (!committed) {
        this.maybeUnwatchExternal(targetOfd)
        if (trackedSignal) void this.scheduleSignalUnwatch(caller.pid)
        if (trackedTty) void this.scheduleTtyUnwatch()
      }
      if (needsAsyncAttach) {
        await targetOfd.unpinIo()
        await epOfd.unpinIo()
      }
    }
  }

  private commitAddedItem(
    epOfd: CanonicalOfd,
    ep: EpollState,
    targetOfd: CanonicalOfd,
    targetFd: number,
    key: string,
    rawEvents: number,
    data: bigint,
    caller: EpollCaller,
  ): void {
    const storedEvents =
      ((rawEvents & ~EpollEventFlag.EPOLLWAKEUP) |
        EpollEventFlag.EPOLLERR |
        EpollEventFlag.EPOLLHUP) >>>
      0
    const registeredQueued =
      targetOfd.resource.kind === OfdResourceKind.SIGNALFD
        ? (this.readPending(caller.pid) & targetOfd.resource.state.mask) !== 0n
        : false
    const item: EpItem = {
      key,
      owner: ep,
      ownerOfd: epOfd,
      targetOfd,
      targetFd,
      events: storedEvents,
      data,
      forceReport: true,
      lastInSeq: 0,
      lastOutSeq: 0,
      lastErrHupSeq: 0,
      lastObservedReadySeq: 0,
      hasObservedReadySeq: false,
      registeredPid: caller.pid,
      registeredQueued,
      matchedSignalSeq: 0,
    }
    ep.items.set(key, item)
    targetOfd.epollWatchers.add(item)
    targetOfd.onEpollRelease = this.releaseHook
    this.totalWatches++

    if (targetOfd.resource.kind === OfdResourceKind.SIGNALFD) {
      this.registerSignalItem(item)
    } else if (targetOfd.resource.kind === OfdResourceKind.TTY) {
      this.registerTtyOfd(targetOfd, caller.contextKey)
    }

    // Wake any parked main waiter even when a secondary pthread performs ADD on a ready signalfd.
    const wakeCaller = caller.isMainClaim ? caller : { ...caller, isMainClaim: true }
    const obs = this.snapshotItemInitial(item, wakeCaller)
    if (obs) {
      item.lastInSeq = obs.inSeq
      item.lastOutSeq = obs.outSeq
      item.lastErrHupSeq = obs.errHupSeq
      const revents = pollMaskToEpollMask(obs.mask) & ((storedEvents & ~EP_PRIVATE_BITS) >>> 0)
      if (revents !== 0) {
        this.wakeOwnerIfMatches(item, obs.mask, new Set())
      }
    }
  }

  private async modifyItem(
    epOfd: CanonicalOfd,
    item: EpItem,
    rawEvents: number,
    data: bigint,
    caller: EpollCaller,
  ): Promise<void> {
    if (item.targetOfd.resource.kind === OfdResourceKind.SIGNALFD) {
      epOfd.pinIo()
      item.targetOfd.pinIo()
      try {
        await awaitSignalfdMaskStable(item.targetOfd.resource.state)
      } finally {
        await item.targetOfd.unpinIo()
        await epOfd.unpinIo()
      }
      if (!item.owner.items.has(item.key)) {
        throw new VfsErrnoError(Errno.ENOENT, "Descriptor removed during epoll_ctl")
      }
      item.registeredQueued =
        (this.readPending(item.registeredPid) & item.targetOfd.resource.state.mask) !== 0n
    }
    const storedEvents =
      ((rawEvents & ~EpollEventFlag.EPOLLWAKEUP) |
        EpollEventFlag.EPOLLERR |
        EpollEventFlag.EPOLLHUP) >>>
      0
    item.events = storedEvents
    item.data = data
    item.forceReport = true
    item.hasObservedReadySeq = false
    // Wake any parked main waiter even when a secondary pthread performs MOD on a ready signalfd.
    const wakeCaller = caller.isMainClaim ? caller : { ...caller, isMainClaim: true }
    const obs = this.snapshotItemInitial(item, wakeCaller)
    if (obs) {
      const revents = pollMaskToEpollMask(obs.mask) & ((storedEvents & ~EP_PRIVATE_BITS) >>> 0)
      if (revents !== 0) {
        this.wakeOwnerIfMatches(item, obs.mask, new Set())
      }
    }
  }

  private removeItem(item: EpItem): void {
    this.unlinkItem(item)
    this.maybeUnwatchExternal(item.targetOfd)
  }

  private unlinkItem(item: EpItem): void {
    const removed = item.owner.items.delete(item.key)
    item.targetOfd.epollWatchers.delete(item)
    if (removed) this.totalWatches = Math.max(0, this.totalWatches - 1)
    if (item.targetOfd.resource.kind === OfdResourceKind.SIGNALFD) {
      const set = this.signalItemsByPid.get(item.registeredPid)
      if (set) {
        set.delete(item)
        if (set.size === 0) {
          this.signalItemsByPid.delete(item.registeredPid)
          void this.scheduleSignalUnwatch(item.registeredPid)
        }
      }
    }
  }

  private registerSignalItem(item: EpItem): void {
    let set = this.signalItemsByPid.get(item.registeredPid)
    if (!set) {
      set = new Set()
      this.signalItemsByPid.set(item.registeredPid, set)
    }
    set.add(item)
  }

  private registerTtyOfd(ofd: CanonicalOfd, contextKey: ContextKey): void {
    this.ttyWatchedOfds.add(ofd)
    this.ttyOfdContext.set(ofd.id, contextKey)
  }

  private adjustPendingCount<K>(counts: Map<K, number>, key: K, delta: number): void {
    const next = (counts.get(key) ?? 0) + delta
    if (next <= 0) counts.delete(key)
    else counts.set(key, next)
  }

  private enqueueKeyedTransition<K>(
    chains: Map<K, Promise<void>>,
    key: K,
    step: () => Promise<void>,
  ): Promise<void> {
    const previous = chains.get(key)
    const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(step)
    const cleanup = () => {
      if (chains.get(key) === tracked) {
        chains.delete(key)
      }
    }
    const tracked = next.then(cleanup, cleanup)
    chains.set(key, tracked)
    return next
  }

  private ensureSignalWatch(pid: number): Promise<void> {
    return this.enqueueKeyedTransition(this.signalWatchChains, pid, async () => {
      if (this.activeSignalWatchPids.has(pid)) return
      await this.host.watchSignal?.(pid, true)
      this.activeSignalWatchPids.add(pid)
    })
  }

  private scheduleSignalUnwatch(pid: number): Promise<void> {
    return this.enqueueKeyedTransition(this.signalWatchChains, pid, async () => {
      if ((this.signalItemsByPid.get(pid)?.size ?? 0) > 0) return
      if ((this.pendingSignalAdds.get(pid) ?? 0) > 0) return
      if (!this.activeSignalWatchPids.delete(pid)) return
      try {
        await this.host.watchSignal?.(pid, false)
      } catch {
        // Best-effort teardown when the process owner is already stopping.
      }
    })
  }

  private enqueueTtyWatch(step: () => Promise<void>): Promise<void> {
    const previous = this.ttyWatchChain
    const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(step)
    const cleanup = () => {
      if (this.ttyWatchChain === tracked) this.ttyWatchChain = undefined
    }
    const tracked = next.then(cleanup, cleanup)
    this.ttyWatchChain = tracked
    return next
  }

  private ensureTtyWatch(): Promise<void> {
    return this.enqueueTtyWatch(async () => {
      if (this.activeTtyWatch) return
      await this.host.watchTty?.(true)
      this.activeTtyWatch = true
    })
  }

  private scheduleTtyUnwatch(): Promise<void> {
    return this.enqueueTtyWatch(async () => {
      if (this.ttyWatchedOfds.size > 0 || this.pendingTtyAdds > 0) return
      if (!this.activeTtyWatch) return
      this.activeTtyWatch = false
      try {
        await this.host.watchTty?.(false)
      } catch {
        // Best-effort teardown when the process owner is already stopping.
      }
    })
  }

  private maybeUnwatchExternal(ofd: CanonicalOfd): void {
    if (ofd.epollWatchers.size > 0) return
    if (ofd.resource.kind === OfdResourceKind.SOCKET_END) {
      void this.scheduleSocketUnwatch(ofd)
      return
    }
    if (ofd.resource.kind === OfdResourceKind.PIPE_END) {
      if ((this.pendingPipeAdds.get(ofd.id) ?? 0) > 0) return
      this.pipeWatchPromises.delete(ofd.id)
      this.host.pipeRelay?.unwatchPipeEpoll(ofd.id)
      return
    }
    if (ofd.resource.kind === OfdResourceKind.TTY) {
      this.ttyOfdContext.delete(ofd.id)
      this.ttyWatchedOfds.delete(ofd)
      void this.scheduleTtyUnwatch()
    }
  }

  /**
   * Serialize ALL socket watch/unwatch transitions (`0 -> 1`, `1 -> 0`, and immediate re-add) per
   * socket OFD on one per-OFD `watchTransitionChain: Promise<void>` so a delayed unwatch can never
   * cancel a replacement watch and slab slots are recycled ONLY after `unwatchSocket` acknowledges.
   */
  private ensureSocketWatch(ofd: CanonicalOfd): Promise<void> {
    if (ofd.resource.kind !== OfdResourceKind.SOCKET_END) return Promise.resolve()
    const endpointId = ofd.resource.endpointId
    return this.enqueueKeyedTransition(this.socketChains, ofd.id, async () => {
      if (this.socketWatchByOfd.has(ofd.id)) return
      if (!this.host.watchSocket) {
        throw new VfsErrnoError(Errno.ENOTSUP, "Socket epoll bridge is unavailable")
      }
      const slotIndex = this.freeSocketSlots.pop()
      if (slotIndex === undefined) {
        throw new VfsErrnoError(Errno.ENOSPC, "Socket epoll slab slots exhausted")
      }
      try {
        const needsSlab = this.socketSlabWords === undefined
        const result = await this.host.watchSocket(endpointId, slotIndex, needsSlab)
        if (result.slab && this.socketSlabWords === undefined) {
          this.socketSlabWords = new Int32Array(result.slab)
        }
        if (this.socketSlabWords === undefined) {
          throw new VfsErrnoError(Errno.ENOMEM, "Socket epoll slab was not delivered")
        }
        this.socketWatchByOfd.set(ofd.id, { slotIndex, endpointId, ofd })
        this.socketOfdBySlot.set(slotIndex, ofd)
      } catch (error) {
        this.freeSocketSlots.push(slotIndex)
        throw error
      }
    })
  }

  private scheduleSocketUnwatch(ofd: CanonicalOfd): Promise<void> {
    if (ofd.resource.kind !== OfdResourceKind.SOCKET_END) return Promise.resolve()
    return this.enqueueKeyedTransition(this.socketChains, ofd.id, async () => {
      if (ofd.epollWatchers.size > 0) return
      const active = this.socketWatchByOfd.get(ofd.id)
      if (!active) return
      this.socketWatchByOfd.delete(ofd.id)
      this.socketOfdBySlot.delete(active.slotIndex)
      try {
        await this.host.unwatchSocket?.(active.endpointId, active.slotIndex)
      } catch {
        // Quarantine unacknowledged slots: the net worker may still hold and write to this slot.
        return
      }
      // Recycle slab slot ONLY after `unwatchSocket` acknowledgement succeeds.
      this.freeSocketSlots.push(active.slotIndex)
    })
  }

  private ensurePipeWatch(ofd: CanonicalOfd, fds: ProcessFdTable): Promise<void> {
    const relay = this.host.pipeRelay
    if (!relay) return Promise.resolve()
    const existing = this.pipeWatchPromises.get(ofd.id)
    if (existing) return existing
    const targets = buildPipeRelayTargets(ofd, fds)
    if (!targets) return Promise.resolve()
    const fifoEnd = ofd.resource.kind === OfdResourceKind.PIPE_END ? ofd.resource.fifo : undefined
    const hideHangup = fifoEnd ? () => fifoEnd.hidesHangup() : undefined
    const watch = relay
      .watchPipeEpoll(
        ofd.id,
        targets,
        (mask) => {
          this.notifyOfd(ofd, mask)
        },
        hideHangup,
      )
      .then((ok) => {
        if (ok) return
        if (this.pipeWatchPromises.get(ofd.id) === watch) {
          this.pipeWatchPromises.delete(ofd.id)
        }
        throw new VfsErrnoError(Errno.ENOTSUP, "Pipe is not served for epoll watch")
      })
      .catch((error) => {
        if (this.pipeWatchPromises.get(ofd.id) === watch) {
          this.pipeWatchPromises.delete(ofd.id)
        }
        throw error
      })
    this.pipeWatchPromises.set(ofd.id, watch)
    return watch
  }

  private readPending(pid: number): bigint {
    return this.host.readPendingSignals ? this.host.readPendingSignals(pid) : 0n
  }

  private snapshotItemInitial(item: EpItem, caller: EpollCaller): TargetObservation | null {
    return this.observeItem(item, caller, new Map(), new Map())
  }

  private observeItem(
    item: EpItem,
    caller: EpollCaller,
    targetCache: Map<CanonicalOfd, TargetObservation>,
    nestedCache: Map<EpollState, NestedObservation>,
  ): TargetObservation | null {
    const ofd = item.targetOfd
    const res = ofd.resource
    if (res.kind === OfdResourceKind.SIGNALFD) {
      return this.observeSignalfdItem(item, res.state.mask, caller)
    }
    if (res.kind === OfdResourceKind.EPOLL) {
      const nested = this.evalNested(res.state, caller, targetCache, nestedCache)
      return {
        mask: nested.ready ? PollEvent.POLLIN : 0,
        inSeq: nested.inEventSeq,
        outSeq: 0,
        errHupSeq: res.state.closed ? 1 : 0,
        ...(nested.callerFiltered ? { callerFiltered: true } : {}),
      }
    }
    const cached = targetCache.get(ofd)
    if (cached) return cached
    const observed = this.observeCallerIndependentOfd(ofd, caller.contextKey)
    if (observed) targetCache.set(ofd, observed)
    return observed
  }

  private observeSignalfdItem(
    item: EpItem,
    mask: bigint,
    caller: EpollCaller,
  ): TargetObservation | null {
    // Gate on `item.registeredQueued` first (matching Linux `eventpoll` wake-queue semantics).
    if (!item.registeredQueued) return null
    const regPending = (this.readPending(item.registeredPid) & mask) !== 0n
    if (!regPending) {
      item.registeredQueued = false
      return null
    }
    // Secondary pthreads (`PROCESS_WIDE`) NEVER see readiness or consume `EPOLLONESHOT`.
    if (!caller.isMainClaim) {
      return { mask: 0, inSeq: 0, outSeq: 0, errHupSeq: 0, callerFiltered: true }
    }
    const callerPending = (this.readPending(caller.pid) & mask) !== 0n
    if (!callerPending) {
      return { mask: 0, inSeq: 0, outSeq: 0, errHupSeq: 0, callerFiltered: true }
    }
    return { mask: PollEvent.POLLIN, inSeq: item.matchedSignalSeq, outSeq: 0, errHupSeq: 0 }
  }

  private observeCallerIndependentOfd(
    ofd: CanonicalOfd,
    fallbackContext: ContextKey,
  ): TargetObservation | null {
    const res = ofd.resource
    if (res.kind === OfdResourceKind.EVENTFD) {
      return {
        mask: eventfdPollMask(res.state),
        inSeq: res.state.inSeq,
        outSeq: res.state.outSeq,
        errHupSeq: res.state.closed ? 1 : 0,
      }
    }
    if (res.kind === OfdResourceKind.TIMERFD) {
      return {
        mask: timerfdPollMask(res.state),
        inSeq: res.state.inSeq,
        outSeq: 0,
        errHupSeq: res.state.closed ? 1 : 0,
      }
    }
    if (res.kind === OfdResourceKind.SOCKET_END) {
      const watch = this.socketWatchByOfd.get(ofd.id)
      if (!watch || !this.socketSlabWords) {
        return { mask: PollEvent.POLLHUP, inSeq: 0, outSeq: 0, errHupSeq: 1 }
      }
      return readSocketEpollSlot(this.socketSlabWords, watch.slotIndex)
    }
    if (res.kind === OfdResourceKind.PIPE_END) {
      const hideHangup = res.fifo?.hidesHangup() ?? false
      const state = this.host.pipeRelay?.readPipeEpoll(ofd.id, hideHangup)
      if (!state) {
        return { mask: ofd.isClosed ? PollEvent.POLLHUP : 0, inSeq: 0, outSeq: 0, errHupSeq: 0 }
      }
      return state
    }
    if (res.kind === OfdResourceKind.TTY) {
      const ctxKey = this.ttyOfdContext.get(ofd.id) ?? fallbackContext
      const table = this.host.ttyTables?.get(ctxKey) ?? this.host.ttyTables?.get(fallbackContext)
      if (!table) {
        return { mask: PollEvent.POLLHUP, inSeq: 0, outSeq: 0, errHupSeq: -1 }
      }
      return ttyEpollState(table, res.endpointId, res.role)
    }
    return null
  }

  private evaluateItem(
    item: EpItem,
    caller: EpollCaller,
    targetCache: Map<CanonicalOfd, TargetObservation>,
    nestedCache: Map<EpollState, NestedObservation>,
  ): EvaluatedHit | null {
    return this.evaluateItemResult(item, caller, targetCache, nestedCache).hit
  }

  private evaluateItemResult(
    item: EpItem,
    caller: EpollCaller,
    targetCache: Map<CanonicalOfd, TargetObservation>,
    nestedCache: Map<EpollState, NestedObservation>,
  ): { readonly hit: EvaluatedHit | null; readonly callerFiltered: boolean } {
    // Disabled `EPOLLONESHOT` clears all non-private bits (skips even implicit EPOLLERR|EPOLLHUP).
    const interest = (item.events & ~EP_PRIVATE_BITS) >>> 0
    if (interest === 0) return { hit: null, callerFiltered: false }
    const obs = this.observeItem(item, caller, targetCache, nestedCache)
    if (!obs) return { hit: null, callerFiltered: false }
    const callerFiltered = obs.callerFiltered === true
    const revents = (pollMaskToEpollMask(obs.mask) & interest) >>> 0
    if (revents === 0) return { hit: null, callerFiltered }
    const isEdge = (item.events & EpollEventFlag.EPOLLET) !== 0
    if (isEdge && !edgeTriggeredMatches(item, revents, obs)) {
      return { hit: null, callerFiltered }
    }
    return { hit: { item, revents, obs }, callerFiltered: false }
  }

  private evalNested(
    ep: EpollState,
    caller: EpollCaller,
    targetCache: Map<CanonicalOfd, TargetObservation>,
    nestedCache: Map<EpollState, NestedObservation>,
  ): NestedObservation {
    const cached = nestedCache.get(ep)
    if (cached) return cached
    let anyReady = false
    let anyCallerFiltered = false
    let edgeAdvanced = false
    for (const item of ep.items.values()) {
      const { hit, callerFiltered } = this.evaluateItemResult(
        item,
        caller,
        targetCache,
        nestedCache,
      )
      if (!hit) {
        if (callerFiltered) anyCallerFiltered = true
        else item.hasObservedReadySeq = false
        continue
      }
      anyReady = true
      const sig = relevantSeqSignature(hit.revents, hit.obs)
      if (item.hasObservedReadySeq && item.lastObservedReadySeq === sig) continue
      item.lastObservedReadySeq = sig
      item.hasObservedReadySeq = true
      edgeAdvanced = true
    }
    if (edgeAdvanced) {
      ep.inEventSeq = (ep.inEventSeq + 1) | 0
    }
    const result: NestedObservation = {
      ready: anyReady,
      inEventSeq: ep.inEventSeq,
      callerFiltered: anyCallerFiltered,
    }
    nestedCache.set(ep, result)
    return result
  }

  private commitDeliveredHit(ep: EpollState, hit: EvaluatedHit): void {
    const { item, revents, obs } = hit
    item.forceReport = false
    if ((revents & EPOLL_IN_EVENTS) !== 0) item.lastInSeq = obs.inSeq
    if ((revents & EPOLL_OUT_EVENTS) !== 0) item.lastOutSeq = obs.outSeq
    if ((revents & EPOLL_ERR_HUP_EVENTS) !== 0) item.lastErrHupSeq = obs.errHupSeq
    if ((item.events & EpollEventFlag.EPOLLONESHOT) !== 0) {
      item.events = (item.events & EP_PRIVATE_BITS) >>> 0
    }
    // Round-robin fairness: move delivered item to the tail of `ep.items`.
    ep.items.delete(item.key)
    ep.items.set(item.key, item)
  }

  private propagateWake(ofd: CanonicalOfd, mask: number, visited: Set<EpollState>): void {
    for (const item of Array.from(ofd.epollWatchers)) {
      this.wakeOwnerIfMatches(item, mask, visited)
    }
  }

  private wakeOwnerIfMatches(item: EpItem, mask: number, visited: Set<EpollState>): void {
    const interest = (item.events & ~EP_PRIVATE_BITS) >>> 0
    if (interest === 0) return
    if ((pollMaskToEpollMask(mask) & interest) === 0) return
    const owner = item.owner
    if (visited.has(owner)) return
    visited.add(owner)
    wakeEventWaiters(owner.waiterTokens)
    if (item.ownerOfd.epollWatchers.size > 0) {
      this.propagateWake(item.ownerOfd, PollEvent.POLLIN, visited)
    }
  }
}
