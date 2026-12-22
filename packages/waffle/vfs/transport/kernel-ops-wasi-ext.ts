import { Errno, VfsErrnoError } from "../errno.js"
import { RIGHT_FD_WRITE } from "../../core/rights.js"
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_WRITE,
  openRightsForAccess,
} from "../kernel/index.js"
import { decodePathBytes } from "../../core/path-bytes.js"
import { encodeBytePath } from "../bytes.js"
import { openNodeWatch } from "../node-watch.js"
import {
  FILE_SEAL_ALL,
  MEMFD_KNOWN_FLAGS,
  MEMFD_NAME_MAX,
  MEMFD_WASI_RIGHTS,
  MemfdFlag,
} from "../../core/wasi/memfd-seals.js"
import { OpenAccess } from "../../core/open-access.js"
import { encodeSlotDescription } from "./slot-description.js"
import {
  type ContextKey,
  WatchChangeKind,
  type InodeId,
  type MountId,
  type WatchBatch,
} from "../types.js"
import type {
  GuestWatchEvent,
  SerializedGuestWatchBatch,
  SerializedGuestWatchEntry,
} from "./codec.js"
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js"
import { LANE_PAYLOAD_BYTES, StatFlagBit, VfsOpcode, wakeWatchWaiters } from "./lane-layout.js"
import { OfdResourceKind } from "../kernel/ofd.js"
import { WatchBatchKind, WatchDrainKind } from "../../core/watch-batch-kind.js"

const utf8Encoder = new TextEncoder()
/** Unread events one guest watch holds before it reports overflow (the guest then ends it). */
const MAX_QUEUED_WATCH_EVENTS = 128

/**
 * The watches one consumer opened on one lane. Several watch tables can share a lane (two WASI
 * instances over one client, possibly from different module copies), and a drain must return
 * only its caller's watches. The kernel names each group by the id of the watch that started it,
 * so no two consumers can pick the same name.
 */
interface DrainGroup {
  readonly id: number
  readonly ready: Set<GuestWatchSub>
  /** Registered watches; the group is reclaimed with the last one. */
  open: number
}

interface GuestWatchSub {
  readonly id: number
  readonly contextKey: ContextKey
  readonly controller: AbortController
  readonly queue: GuestWatchEvent[]
  /** The opener lane's control words; its watch cell wakes for this watch. */
  readonly ctrl: Int32Array
  /**
   * The watches of the opener's drain group with queued events, an overflow or an unreported
   * end, in the order they became ready. WATCH_DRAIN serves this set.
   */
  readonly ready: Set<GuestWatchSub>
  readonly group: DrainGroup
  closed: boolean
  overflowed: boolean
  /** Callback invoked when a watch commits or closes, waking park words and mixed-poll bridges. */
  readonly onNotify?: (ctrl: Int32Array) => void
  /** A kernel-side end has been returned to the guest at least once. */
  endReported: boolean
}

interface SerializedGuestWatchDrain {
  /** Ready watches remain that did not fit this reply. */
  readonly more: boolean
  readonly entries: readonly SerializedGuestWatchEntry[]
}

interface TakenWatchBatch {
  readonly batch: SerializedGuestWatchBatch
  /** Encoded bytes of the batch inside its frame, the frame included. */
  readonly bytes: number
}

/** The next event fits only a WATCH_READ reply of its own. */
const NEEDS_READ = WatchDrainKind.READ

const jsonBytes = (value: unknown) => utf8Encoder.encode(JSON.stringify(value)).byteLength
/** WATCH_READ replies with one bare batch: `{"kind":"events","events":[…]}`. */
const READ_REPLY_FRAME_BYTES = jsonBytes({ kind: WatchBatchKind.events, events: [] })
/** The `[` and `]` around a WATCH_DRAIN reply's entries. */
const DRAIN_REPLY_FRAME_BYTES = 2
/** "overflow" is the longest batch kind: two bytes more than "events" or "closed". */
const LONGEST_KIND_EXTRA_BYTES = 2

/** Per-dispatcher registry for guest SAB watches (Phase 5). */
export class WasiExtRegistry {
  private readonly watches = new Map<number, GuestWatchSub>()
  /**
   * Drain groups per opener lane, keyed by its control words. A group lives while it has a watch;
   * a released lane's groups go with it.
   */
  private readonly groupsByLane = new WeakMap<Int32Array, Map<number, DrainGroup>>()
  private nextWatchId = 1
  private closed = false

  constructor(private readonly onWatchNotify?: (ctrl: Int32Array) => void) {}

  /**
   * Register a watch on the node behind `fd`. Registration that loses a race with the process's
   * exit (or dispatcher shutdown) releases its subscription and fails, so no watch outlives
   * its owner.
   */
  async openWatch(
    host: Phase2DispatchHost,
    contextKey: ContextKey,
    fd: number,
    recursive: boolean,
    laneCtrl: Int32Array,
    drainGroup: number,
  ): Promise<number> {
    const proc = host.processTable.requireProcess(contextKey)
    const node = watchedNode(proc.fds.require(fd, FD_RIGHT_READ, host.descriptors).ofd)
    const joined = drainGroup === 0 ? undefined : this.groupsByLane.get(laneCtrl)?.get(drainGroup)
    if (drainGroup !== 0 && !joined) {
      throw new VfsErrnoError(Errno.EINVAL, `Unknown drain group ${drainGroup}`)
    }
    const controller = new AbortController()
    const batches = await openNodeWatch(host.engine, node.mountId, node.inode, proc.caller, {
      recursive,
      signal: controller.signal,
    })
    if (this.closed || !host.processTable.isIncarnationAlive(contextKey, proc.incarnation)) {
      controller.abort()
      throw new VfsErrnoError(Errno.ECANCELED, "Watch owner exited during registration")
    }
    if (joined && this.groupsByLane.get(laneCtrl)?.get(drainGroup) !== joined) {
      controller.abort()
      throw new VfsErrnoError(Errno.EINVAL, `Drain group ${drainGroup} ended during registration`)
    }
    const id = this.nextWatchId++
    const group = joined ?? this.startGroup(laneCtrl, id)
    group.open++
    const sub: GuestWatchSub = {
      id,
      contextKey,
      controller,
      queue: [],
      ctrl: laneCtrl,
      ready: group.ready,
      group,
      closed: false,
      overflowed: false,
      endReported: false,
      ...(this.onWatchNotify ? { onNotify: this.onWatchNotify } : {}),
    }
    this.watches.set(id, sub)
    void pumpWatch(sub, batches)
    return id
  }

  /** Take the queued events that fit one reply; a remainder re-arms the watch cell. */
  readWatch(contextKey: ContextKey, watchId: number): SerializedGuestWatchBatch {
    const sub = this.watches.get(watchId)
    if (!sub || sub.contextKey !== contextKey) {
      throw new VfsErrnoError(Errno.EBADF, `Unknown watch id ${watchId}`)
    }
    // A bare batch is the smallest reply: whatever it cannot carry overflows, so this always takes.
    const { batch } = takeWatchBatch(
      sub,
      READ_REPLY_FRAME_BYTES,
      LANE_PAYLOAD_BYTES,
      LANE_PAYLOAD_BYTES,
    ) as TakenWatchBatch
    if (watchPending(sub)) {
      wakeWatchWaiters(sub.ctrl)
      sub.onNotify?.(sub.ctrl)
      return batch
    }
    sub.ready.delete(sub)
    return batch
  }

  /**
   * Take the entries of the drain group's ready watches that fit one reply, oldest ready first.
   * Costs O(ready watches); idle watches and other groups' watches are never visited. `more`
   * reports ready watches left for the next drain, so the guest fetches them without waiting for
   * another commit.
   */
  drainWatches(laneCtrl: Int32Array, drainGroup: number): SerializedGuestWatchDrain {
    const entries: SerializedGuestWatchEntry[] = []
    const ready = this.groupsByLane.get(laneCtrl)?.get(drainGroup)?.ready
    if (!ready) return { more: false, entries }
    const alone = LANE_PAYLOAD_BYTES - DRAIN_REPLY_FRAME_BYTES
    let left = alone
    for (const sub of ready) {
      const separator = entries.length > 0 ? 1 : 0
      const frame = jsonBytes({ id: sub.id, kind: WatchBatchKind.events, events: [] })
      const taken = takeWatchBatch(sub, frame, left - separator, alone)
      if (!taken) return { more: true, entries }
      if (taken === NEEDS_READ) {
        // The watch stays ready until the caller's WATCH_READ takes the event.
        left -= frame + separator
        entries.push({ id: sub.id, kind: NEEDS_READ, events: [] })
        continue
      }
      left -= taken.bytes + separator
      entries.push({ id: sub.id, ...taken.batch })
      ready.delete(sub)
      if (!watchPending(sub)) continue
      // The reply is full; requeue the remainder behind the other ready watches.
      ready.add(sub)
      return { more: true, entries }
    }
    return { more: false, entries }
  }

  closeWatch(contextKey: ContextKey, watchId: number): void {
    const sub = this.watches.get(watchId)
    if (!sub || sub.contextKey !== contextKey) return
    this.forgetWatch(sub)
  }

  hasProcessWatches(contextKey: ContextKey): boolean {
    for (const sub of this.watches.values()) if (sub.contextKey === contextKey) return true
    return false
  }

  closeProcessWatches(contextKey: ContextKey): void {
    for (const sub of Array.from(this.watches.values())) {
      if (sub.contextKey === contextKey) this.forgetWatch(sub)
    }
  }

  private startGroup(ctrl: Int32Array, id: number): DrainGroup {
    let groups = this.groupsByLane.get(ctrl)
    if (!groups) {
      groups = new Map()
      this.groupsByLane.set(ctrl, groups)
    }
    const group: DrainGroup = { id, ready: new Set(), open: 0 }
    groups.set(id, group)
    return group
  }

  private forgetWatch(sub: GuestWatchSub): void {
    sub.closed = true
    sub.controller.abort()
    this.watches.delete(sub.id)
    sub.ready.delete(sub)
    if (--sub.group.open === 0) this.groupsByLane.get(sub.ctrl)?.delete(sub.group.id)
  }

  async closeAll(): Promise<void> {
    this.closed = true
    for (const sub of Array.from(this.watches.values())) this.forgetWatch(sub)
  }
}

function watchedNode(ofd: CanonicalOfd): { readonly mountId: MountId; readonly inode: InodeId } {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return { mountId: ofd.resource.file.mountId, inode: ofd.resource.file.inode }
  }
  throw new VfsErrnoError(Errno.EINVAL, "watch requires a VFS file or directory descriptor")
}

async function pumpWatch(sub: GuestWatchSub, batches: AsyncIterable<WatchBatch>): Promise<void> {
  let seq = 1n
  const nextId = () => String(seq++)
  try {
    for await (const batch of batches) {
      if (sub.closed) break
      if (enqueueWatchBatch(sub, batch, nextId)) markWatchReady(sub)
    }
  } catch {
    // Aborted or unmounted
  } finally {
    // A guest close or process exit already forgot the watch; only a kernel-side end (mount
    // retirement, root expiry) is news the guest must wake for.
    const ended = !sub.closed
    sub.closed = true
    if (ended) markWatchReady(sub)
  }
}

function markWatchReady(sub: GuestWatchSub): void {
  sub.ready.add(sub)
  wakeWatchWaiters(sub.ctrl)
  sub.onNotify?.(sub.ctrl)
}

/** The guest has something to read: events, an overflow, or a kernel-side end not yet reported. */
function watchPending(sub: GuestWatchSub): boolean {
  return sub.overflowed || sub.queue.length > 0 || (sub.closed && !sub.endReported)
}

/**
 * Queue a committed batch for the guest. Like inotify, an event identical to the newest unread
 * one merges into it; more than MAX_QUEUED_WATCH_EVENTS unread events become one overflow.
 * Returns whether the guest-visible state changed.
 */
function enqueueWatchBatch(sub: GuestWatchSub, batch: WatchBatch, nextId: () => string): boolean {
  if (batch.kind === "durable") return false
  if (batch.kind === "gap") return markOverflow(sub)
  if (sub.overflowed) return false
  let changed = false
  for (const ch of batch.changes) {
    const type =
      ch.kind === WatchChangeKind.MODIFY || ch.kind === WatchChangeKind.METADATA
        ? "change"
        : "rename"
    // An in-scope rename pair reports the vacated name, then the new one.
    if (ch.from && !queueWatchEvent(sub, type, ch.from, nextId)) return markOverflow(sub)
    if (!queueWatchEvent(sub, type, ch.path, nextId)) return markOverflow(sub)
    changed = true
  }
  return changed
}

/** Returns false when the queue is full. */
function queueWatchEvent(
  sub: GuestWatchSub,
  type: GuestWatchEvent["type"],
  path: Uint8Array,
  nextId: () => string,
): boolean {
  const name = path.byteLength > 0 ? decodePathBytes(path) : null
  const last = sub.queue[sub.queue.length - 1]
  if (last && last.type === type && last.name === name) return true
  if (sub.queue.length >= MAX_QUEUED_WATCH_EVENTS) return false
  sub.queue.push({ type, id: nextId(), name })
  return true
}

function markOverflow(sub: GuestWatchSub): true {
  sub.queue.length = 0
  sub.overflowed = true
  return true
}

/**
 * Take what fits `budget` bytes, `frame` included. Returns undefined, consuming nothing, when it
 * does not fit, and NEEDS_READ when the next event exceeds `alone`, the room it has as the first
 * entry of this kind of reply. An event that even a bare WATCH_READ batch cannot carry is
 * discarded as an overflow, decided from its exact encoded size.
 */
function takeWatchBatch(
  sub: GuestWatchSub,
  frame: number,
  budget: number,
  alone: number,
): TakenWatchBatch | typeof NEEDS_READ | undefined {
  if (frame + LONGEST_KIND_EXTRA_BYTES > budget) return undefined
  if (sub.overflowed) return overflowWatch(sub, frame)
  if (sub.queue.length > 0) return takeWatchEvents(sub, frame, budget, alone)
  if (!sub.closed) return { batch: { kind: WatchBatchKind.events, events: [] }, bytes: frame }
  sub.endReported = true
  return { batch: { kind: WatchBatchKind.closed, events: [] }, bytes: frame }
}

function overflowWatch(sub: GuestWatchSub, frame: number): TakenWatchBatch {
  sub.overflowed = false
  sub.queue.length = 0
  return {
    batch: { kind: WatchBatchKind.overflow, events: [] },
    bytes: frame + LONGEST_KIND_EXTRA_BYTES,
  }
}

function takeWatchEvents(
  sub: GuestWatchSub,
  frame: number,
  budget: number,
  alone: number,
): TakenWatchBatch | typeof NEEDS_READ | undefined {
  const queue = sub.queue
  let used = frame
  let count = 0
  for (; count < queue.length; count++) {
    const size = jsonBytes(queue[count]) + (count > 0 ? 1 : 0)
    if (count === 0 && READ_REPLY_FRAME_BYTES + size > LANE_PAYLOAD_BYTES) {
      return overflowWatch(sub, frame)
    }
    if (count === 0 && frame + size > alone) return NEEDS_READ
    if (used + size > budget) break
    used += size
  }
  if (count === 0) return undefined
  return { batch: { kind: WatchBatchKind.events, events: queue.splice(0, count) }, bytes: used }
}

/** Reply with `value` as JSON and `res`; callers keep it within the lane payload. */
function finishJson(
  host: Phase2DispatchHost,
  value: unknown,
  res: (length: number) => bigint,
): void {
  const encoded = utf8Encoder.encode(JSON.stringify(value))
  host.getPayloadView().set(encoded, 0)
  host.finishOk(res(encoded.byteLength), encoded.byteLength)
}

/** Dispatch Phase 5 extended WASI opcodes (watches, cross-process FD transfer, socket nodes). */
export async function dispatchWasiExtOp(
  host: Phase2DispatchHost,
  ext: WasiExtRegistry,
  laneCtrl: Int32Array,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.WATCH_OPEN: {
      const watchId = await ext.openWatch(
        host,
        contextKey,
        Number(req.arg0),
        (req.flags & 1) !== 0,
        laneCtrl,
        Number(req.arg1),
      )
      host.finishOk(BigInt(watchId), 0)
      return true
    }
    case VfsOpcode.WATCH_READ: {
      finishJson(host, ext.readWatch(contextKey, Number(req.arg0)), (length) => BigInt(length))
      return true
    }
    case VfsOpcode.WATCH_DRAIN: {
      const drained = ext.drainWatches(laneCtrl, Number(req.arg0))
      finishJson(host, drained.entries, () => (drained.more ? 1n : 0n))
      return true
    }
    case VfsOpcode.WATCH_CLOSE: {
      ext.closeWatch(contextKey, Number(req.arg0))
      host.finishOk(0n, 0)
      return true
    }
    case VfsOpcode.BIND_SOCKET_AT: {
      const created = await withSocketDirFd(host, contextKey, Number(req.arg0), (cwd) =>
        host.engine.createSocketNode(req.payload, req.caller, cwd),
      )
      host.finishOk(created.ino, 0)
      return true
    }
    case VfsOpcode.CONNECT_SOCKET_AT: {
      const resolved = await withSocketDirFd(host, contextKey, Number(req.arg0), (cwd) =>
        host.engine.resolveSocketNode(encodeBytePath(req.payload), req.caller, cwd),
      )
      void (req.flags & StatFlagBit.ROOTED)
      host.finishOk(resolved.ino, 0)
      return true
    }
    case VfsOpcode.MEMFD_CREATE:
      await handleMemfdCreate(host, contextKey, req)
      return true
    case VfsOpcode.FD_GET_SEALS:
      handleFdGetSeals(host, contextKey, req)
      return true
    case VfsOpcode.FD_ADD_SEALS:
      handleFdAddSeals(host, contextKey, req)
      return true
    case VfsOpcode.MMAP_SHARED_ATTACH:
      await handleMmapSharedAttach(host, contextKey, req)
      return true
    case VfsOpcode.MMAP_SHARED_DETACH:
      await handleMmapSharedDetach(host, contextKey, req)
      return true
    default:
      return false
  }
}

async function handleMemfdCreate(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if ((req.flags & ~MEMFD_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Unknown memfd_create flag")
  }
  if ((req.flags & MemfdFlag.EXEC) !== 0 && (req.flags & MemfdFlag.NOEXEC_SEAL) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "MFD_EXEC and MFD_NOEXEC_SEAL are mutually exclusive")
  }
  if (req.payload.byteLength > MEMFD_NAME_MAX) {
    throw new VfsErrnoError(Errno.EINVAL, "memfd_create name exceeds 249 bytes")
  }
  const nameBytes = new Uint8Array(req.payload)
  if (nameBytes.includes(0)) {
    throw new VfsErrnoError(Errno.EINVAL, "memfd_create name contains NUL byte")
  }
  if ((req.flags & MemfdFlag.HUGETLB) !== 0) {
    throw new VfsErrnoError(Errno.ENOSYS, "MFD_HUGETLB is not supported")
  }
  const proc = host.processTable.requireProcess(contextKey)
  const cloexec = (req.flags & MemfdFlag.CLOEXEC) !== 0
  const allowSealing = (req.flags & MemfdFlag.ALLOW_SEALING) !== 0
  const noexecSeal = (req.flags & MemfdFlag.NOEXEC_SEAL) !== 0
  const slot = proc.fds.reserveSlot(0)
  let openedOfd: CanonicalOfd | undefined
  let committed = false
  try {
    const file = host.engine.createMemfd(req.caller, allowSealing, nameBytes, noexecSeal)
    openedOfd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file })
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during memfd_create")
    }
    const requestedBase = req.arg0 === 0n ? MEMFD_WASI_RIGHTS : req.arg0
    const fd = slot.commit(openedOfd, {
      cloexec,
      rights: openRightsForAccess(OpenAccess.READWRITE, true),
      grant: { base: requestedBase & MEMFD_WASI_RIGHTS, inheriting: 0n },
    })
    committed = true
    host.descriptors?.opened(fd)
    const payloadLen = encodeSlotDescription(proc.fds.describe(fd), host.getPayloadView())
    host.finishOk(BigInt(fd), payloadLen)
  } catch (err) {
    slot.release()
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {})
    }
    throw err
  }
}

function handleFdGetSeals(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.requireOpened(Number(req.arg0), host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  }
  const seals = host.engine.getFileSeals(entry.ofd.resource.file)
  host.finishOk(BigInt(seals >>> 0), 0)
}

function handleFdAddSeals(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.requireOpened(Number(req.arg0), host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  }
  // Check sealability and seal bit validity before writability (matching Linux memfd_add_seals).
  host.engine.getFileSeals(entry.ofd.resource.file)
  const seals = Number(BigInt.asUintN(32, req.arg1))
  if ((seals & ~FILE_SEAL_ALL) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Unknown file seal bit")
  }
  if ((entry.rights & FD_RIGHT_WRITE) === 0n || (entry.grant.base & RIGHT_FD_WRITE) === 0n) {
    throw new VfsErrnoError(Errno.EPERM, "F_ADD_SEALS requires a writable descriptor")
  }
  host.engine.addFileSeals(entry.ofd.resource.file, seals)
  host.finishOk(0n, 0)
}

async function handleMmapSharedAttach(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if (!host.sharedMappings) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Shared mappings are unavailable")
  }
  const proc = host.processTable.requireProcess(contextKey)
  const fd = Number(BigInt.asUintN(32, req.arg0))
  const addr = Number(BigInt.asUintN(32, req.arg1))
  const length = Number(BigInt.asUintN(32, req.arg1 >> 32n))
  const entry = proc.fds.requireOpened(fd, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.ENODEV, "MAP_SHARED requires a regular file")
  }
  const requiredRights = FD_RIGHT_READ | FD_RIGHT_WRITE
  if ((entry.rights & requiredRights) !== requiredRights) {
    throw new VfsErrnoError(Errno.EACCES, "MAP_SHARED requires a readable and writable descriptor")
  }
  const file = entry.ofd.resource.file
  entry.ofd.pinIo()
  try {
    const id = await host.sharedMappings.attach(contextKey, file, addr, length, req.arg2)
    host.finishOk(BigInt(id), 0)
  } finally {
    await entry.ofd.unpinIo()
  }
}

async function handleMmapSharedDetach(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if (!host.sharedMappings) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Shared mappings are unavailable")
  }
  const mappingId = Number(BigInt.asUintN(32, req.arg0))
  await host.sharedMappings.detach(contextKey, mappingId)
  host.finishOk(0n, 0)
}

async function withSocketDirFd<T>(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  dirFd: number,
  fn: (cwd: { readonly mountId: string; readonly dirIno: bigint } | undefined) => Promise<T>,
): Promise<T> {
  if (dirFd < 0) return host.processTable.withCwdRef(contextKey, fn)
  const proc = host.processTable.requireProcess(contextKey)
  const ofd = proc.fds.require(dirFd, FD_RIGHT_READ, host.descriptors).ofd
  const dirRef = extractVfsDirRef(ofd)
  ofd.pinIo()
  try {
    return await fn(dirRef)
  } finally {
    await ofd.unpinIo()
  }
}

function extractVfsDirRef(ofd: CanonicalOfd) {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return { mountId: ofd.resource.file.mountId, dirIno: ofd.resource.file.inode }
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory")
}
