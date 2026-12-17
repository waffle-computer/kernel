import { joinPathComponents } from "./bytes.js"
import {
  WatchChangeKind,
  type CommitReceipt,
  type FileIdentity,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type NodeKind,
  type ParentLink,
  type WatchBatch,
  type WatchChange,
} from "./types.js"

const DEFAULT_MAX_QUEUED_BATCHES = 256
const DEFAULT_MAX_QUEUED_BYTES = 64 * 1024
const CHANGE_FIXED_BYTES = 64
const MAX_FANOUT_LINKS = 512
const EMPTY_PATH = new Uint8Array(0)

export interface WatchSubscriptionOptions {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  /**
   * `"subtree"` (default) reports entries below `rootInode` by root-relative path. `"inode"`
   * follows the `rootInode` identity itself wherever it is linked, with an empty path.
   */
  readonly target?: "subtree" | "inode"
  readonly ownerToken?: symbol
  readonly recursive: boolean
  readonly maxQueuedBatches?: number
  readonly maxQueuedBytes?: number
  readonly signal?: AbortSignal
  readonly isCoveredInView?: (inode: InodeId) => boolean
  readonly onWake?: () => void
  readonly onDispose?: () => void
}

interface WatchSubscription {
  readonly id: number
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  readonly inodeTarget: boolean
  readonly ownerToken: symbol | undefined
  readonly recursive: boolean
  readonly maxQueuedBatches: number
  readonly maxQueuedBytes: number
  readonly queue: WatchBatch[]
  readonly waiters: Array<(result: IteratorResult<WatchBatch>) => void>
  readonly isCoveredInView: ((inode: InodeId) => boolean) | undefined
  readonly onWake: (() => void) | undefined
  readonly cleanup: () => void
  queuedBytes: number
  closed: boolean
  /** The newest batch a stream queued, until it is read; the stream's next frame may extend it. */
  unread: ChangesBatch | undefined
}

type ChangesBatch = Extract<WatchBatch, { readonly kind: "changes" }>
type GapBatch = Extract<WatchBatch, { readonly kind: "gap" }>

/** One committed change on its way to the watches it reaches. */
interface Emission {
  readonly event: MutationWatchEvent
  /** Ids count up, so a watch with this id or a higher one opened after the change. */
  readonly nextWatchId: number
  /**
   * The watches this stream frame queued a batch for, or whose unread batch it extended. One stays
   * here after reading its batch, so the frame does not reach it twice.
   */
  readonly queued: Set<WatchSubscription>
}

/** The watches of one volume; dropped with its last watch. */
interface VolumeWatches {
  readonly index: WatchIndex<WatchSubscription>
  /** The newest change, whether or not any watch received it. */
  newest: Emission | undefined
  /** Settles once the newest change and every earlier one are queued. */
  delivered: Promise<void>
}

interface ParentLinkSnapshot {
  readonly parentLinks: readonly ParentLink[] | undefined
  readonly truncated: boolean
}

export interface MutationWatchEvent {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  /** Stream token for consecutive frames in one durability epoch; enables unread tail coalescing. */
  readonly coalesceStream?: symbol
  readonly mutation: bigint
  readonly kind: WatchChange["kind"]
  readonly entryKind: NodeKind
  readonly file: FileIdentity
  readonly inode: InodeId
  readonly parentInode?: InodeId
  readonly name?: Uint8Array
  readonly fromParentInode?: InodeId
  readonly fromName?: Uint8Array
  /** Present for rename(exchange): second moved entry (from dst -> src). */
  readonly exchanged?: {
    readonly entryKind: NodeKind
    readonly file: FileIdentity
    readonly inode: InodeId
  }
}

function wakeWatch(sub: WatchSubscription): void {
  try {
    sub.onWake?.()
  } catch {
    // The batch is already available to the watcher.
  }
}

function clearQueue(sub: WatchSubscription): void {
  sub.queue.length = 0
  sub.queuedBytes = 0
  sub.unread = undefined
}

function estimateBatchBytes(batch: WatchBatch): number {
  if (batch.kind !== "changes") return 32
  let total = 32
  for (const ch of batch.changes) {
    total += CHANGE_FIXED_BYTES + ch.path.byteLength + (ch.from?.byteLength ?? 0)
  }
  return total
}

/** The parts of a watch that decide which changes can reach it. */
export interface IndexedWatch {
  readonly rootInode: InodeId
  /** Follows `rootInode` itself instead of the entries below it. */
  readonly inodeTarget: boolean
  readonly recursive: boolean
}

/**
 * One volume's open watches, filed under the node each hangs off, so a change visits only those it
 * can reach: an identity watch under its inode, a folder watch under its folder. A recursive watch
 * can cover any folder, so every change visits all of those.
 */
export class WatchIndex<T extends IndexedWatch> {
  private readonly open = new Set<T>()
  private readonly recursive = new Set<T>()
  private readonly byFolder = new Map<InodeId, Set<T>>()
  private readonly byIdentity = new Map<InodeId, Set<T>>()
  private pathWatchCount = 0

  /** In opening order. */
  get all(): ReadonlySet<T> {
    return this.open
  }

  /** Watches that report paths, recursive or not; identity watches report none. */
  get pathWatches(): number {
    return this.pathWatchCount
  }

  add(watch: T): void {
    this.open.add(watch)
    if (!watch.inodeTarget) this.pathWatchCount++
    if (isRecursive(watch)) {
      this.recursive.add(watch)
      return
    }
    const filed = this.filing(watch)
    const beside = filed.get(watch.rootInode)
    if (beside) beside.add(watch)
    else filed.set(watch.rootInode, new Set([watch]))
  }

  delete(watch: T): void {
    if (!this.open.delete(watch)) return
    if (!watch.inodeTarget) this.pathWatchCount--
    if (isRecursive(watch)) {
      this.recursive.delete(watch)
      return
    }
    const filed = this.filing(watch)
    const beside = filed.get(watch.rootInode)
    beside?.delete(watch)
    if (beside?.size === 0) filed.delete(watch.rootInode)
  }

  /** The watches a change to `inodes`, with entries in `folders`, can reach. Each is listed once. */
  reachedBy(inodes: ReadonlySet<InodeId>, folders: ReadonlySet<InodeId>): T[] {
    const reached = Array.from(this.recursive)
    collect(reached, this.byFolder, folders)
    collect(reached, this.byIdentity, inodes)
    return reached
  }

  /** The watches a change to `inodes` can reach when nobody knows which folders hold them. */
  reachedAnywhere(inodes: ReadonlySet<InodeId>): T[] {
    return Array.from(this.open).filter(
      (watch) => !watch.inodeTarget || inodes.has(watch.rootInode),
    )
  }

  private filing(watch: T): Map<InodeId, Set<T>> {
    return watch.inodeTarget ? this.byIdentity : this.byFolder
  }
}

/** An identity watch has nothing below it to recurse into. */
function isRecursive(watch: IndexedWatch): boolean {
  return watch.recursive && !watch.inodeTarget
}

function collect<T>(
  into: T[],
  filed: ReadonlyMap<InodeId, ReadonlySet<T>>,
  inodes: ReadonlySet<InodeId>,
): void {
  for (const inode of inodes) {
    for (const watch of filed.get(inode) ?? []) into.push(watch)
  }
}

/**
 * Recursive watch router (Spec Section 4.2).
 * Projects committed mutations across every active view (including bind mounts) of the
 * underlying filesystem in strict commit order, with bounded byte & batch queues and
 * lifetime binding to rooted capabilities and mounts. Each volume files its watches by the node
 * they hang off (`WatchIndex`), so a change visits the ones it can reach and never scans the rest.
 */
export class VfsWatchManager {
  private readonly volumes = new Map<FilesystemDriver, VolumeWatches>()
  /** The newest durable commit emitted per volume driver. */
  private readonly durableEmitted = new WeakMap<FilesystemDriver, bigint>()
  private nextId = 1

  /** Number of live subscriptions; every close, abort, expiry and mount retirement lowers it. */
  get size(): number {
    let size = 0
    for (const volume of this.volumes.values()) size += volume.index.all.size
    return size
  }

  subscribe(options: WatchSubscriptionOptions): {
    readonly id: number
    readonly iterable: AsyncIterable<WatchBatch>
    readonly close: () => void
  } {
    const id = this.nextId++
    let disposed = false
    const detachAndNotify = () => {
      if (disposed) return
      disposed = true
      options.signal?.removeEventListener("abort", onAbort)
      this.removeSubscription(sub)
      options.onDispose?.()
    }
    const sub: WatchSubscription = {
      id,
      mountId: options.mountId,
      driver: options.driver,
      rootInode: options.rootInode,
      inodeTarget: options.target === "inode",
      ownerToken: options.ownerToken,
      recursive: options.recursive,
      maxQueuedBatches: options.maxQueuedBatches ?? DEFAULT_MAX_QUEUED_BATCHES,
      maxQueuedBytes: options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES,
      queue: [],
      waiters: [],
      isCoveredInView: options.isCoveredInView,
      onWake: options.onWake,
      cleanup: detachAndNotify,
      queuedBytes: 0,
      closed: false,
      unread: undefined,
    }
    const close = () => this.closeSubscription(sub)
    const onAbort = () => close()

    this.volumeFor(options.driver).index.add(sub)
    if (options.signal?.aborted) {
      close()
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true })
    }

    const iterable: AsyncIterable<WatchBatch> = {
      [Symbol.asyncIterator]: () => ({
        next: () => this.nextBatch(sub),
        return: async () => {
          close()
          return { value: undefined, done: true }
        },
      }),
    }
    return { id, iterable, close }
  }

  /**
   * Project and enqueue a committed mutation for every watch viewing the same driver (including
   * bind mounts). The call itself fixes which watches receive it: one opened later, while a parent
   * lookup is still running, does not.
   */
  emitMutation(event: MutationWatchEvent): Promise<void> {
    const volume = this.volumes.get(event.driver)
    if (!volume) return Promise.resolve()
    const emission = this.beginEmission(volume, event)
    volume.delivered = this.deliver(volume, emission, volume.delivered)
    return volume.delivered
  }

  /**
   * Emit a durable watermark batch to all watchers on a volume's driver. Watermarks only move
   * forward: concurrent syncs can return their receipts out of commit order, and an older one
   * tells a watcher nothing new.
   */
  emitDurableForDriver(driver: FilesystemDriver, receipt: CommitReceipt): void {
    const emitted = this.durableEmitted.get(driver)
    if (emitted !== undefined && receipt.commit < emitted) return
    this.durableEmitted.set(driver, receipt.commit)
    for (const sub of Array.from(this.volumes.get(driver)?.index.all ?? [])) {
      if (sub.closed) continue
      this.pushBatch(sub, { kind: "durable", receipt })
    }
  }

  /** Queue a terminal gap and retire all watchers bound to `mountId`. */
  invalidateMount(mountId: MountId, reason: "reopened" | "replaced"): void {
    for (const sub of this.allSubscriptions()) {
      if (sub.mountId === mountId) this.terminateWithGap(sub, reason)
    }
  }

  /** Queue a terminal gap and retire all watchers belonging to a stale rooted capability. */
  expireOwner(ownerToken: symbol, reason: "reopened" | "replaced"): void {
    for (const sub of this.allSubscriptions()) {
      if (sub.ownerToken !== ownerToken) continue
      this.terminateWithGap(sub, reason)
    }
  }

  /** Close and retire all watchers belonging to a closed rooted capability (no extra gap). */
  closeOwner(ownerToken: symbol): void {
    for (const sub of this.allSubscriptions()) {
      if (sub.ownerToken === ownerToken) this.closeSubscription(sub)
    }
  }

  private terminateWithGap(sub: WatchSubscription, reason: "reopened" | "replaced"): void {
    if (sub.closed) return
    clearQueue(sub)
    const gap: GapBatch = { kind: "gap", reason }
    const waiting = sub.waiters.shift()
    if (waiting) waiting({ value: gap, done: false })
    else sub.queue.push(gap)
    this.closeSubscription(sub, true)
  }

  private closeSubscription(sub: WatchSubscription, preserveQueue = false): void {
    if (sub.closed) return
    sub.closed = true
    if (!preserveQueue) clearQueue(sub)
    sub.cleanup()
    while (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!
      resolve({ value: undefined, done: true })
    }
    wakeWatch(sub)
  }

  private volumeFor(driver: FilesystemDriver): VolumeWatches {
    const open = this.volumes.get(driver)
    if (open) return open
    const volume: VolumeWatches = {
      index: new WatchIndex(),
      newest: undefined,
      delivered: Promise.resolve(),
    }
    this.volumes.set(driver, volume)
    return volume
  }

  private removeSubscription(sub: WatchSubscription): void {
    const volume = this.volumes.get(sub.driver)
    if (!volume) return
    volume.index.delete(sub)
    volume.newest?.queued.delete(sub)
    if (volume.index.all.size === 0) this.volumes.delete(sub.driver)
  }

  private allSubscriptions(): WatchSubscription[] {
    return Array.from(this.volumes.values()).flatMap((volume) => Array.from(volume.index.all))
  }

  /**
   * Record `event` as the volume's newest change. Directly after a frame of the same stream, each
   * watch that has not read that frame yet gets its batch extended instead of a second one.
   */
  private beginEmission(volume: VolumeWatches, event: MutationWatchEvent): Emission {
    const emission: Emission = { event, nextWatchId: this.nextId, queued: new Set() }
    const previous = volume.newest
    volume.newest = emission
    const stream = event.coalesceStream
    if (stream === undefined || previous?.event.coalesceStream !== stream) return emission
    for (const sub of previous.queued) {
      // A watcher that read the prefix needs a new batch, as does one with something queued after it.
      if (!sub.unread || sub.queue.at(-1) !== sub.unread) continue
      // Same paths and byte charge.
      sub.unread = { ...sub.unread, mutation: event.mutation }
      sub.queue[sub.queue.length - 1] = sub.unread
      emission.queued.add(sub)
    }
    return emission
  }

  private async deliver(
    volume: VolumeWatches,
    emission: Emission,
    earlier: Promise<void>,
  ): Promise<void> {
    const { event } = emission
    // A failed lookup loses a watch event, but the mutation has already applied.
    const snapshot = awaitedByPathWatch(volume, emission)
      ? await this.captureProjectionSnapshot(event).catch(() => ({
          parentLinks: undefined,
          truncated: true,
        }))
      : { parentLinks: undefined, truncated: false }
    // An earlier change can still be looking up its parents; watches see changes in commit order.
    await earlier
    for (const sub of mutationTargets(volume, emission, snapshot)) {
      if (sub.closed) continue
      // An identity watch needs no aliases, so a truncated fan-out cannot cost it events.
      if (snapshot.truncated && !sub.inodeTarget) {
        this.pushOverflowGap(sub)
        continue
      }
      const changes = await this.projectFromSnapshot(sub, event, snapshot).catch(
        (): "overflow" => "overflow",
      )
      if (changes === "overflow") {
        this.pushOverflowGap(sub)
        continue
      }
      if (changes.length === 0) continue
      this.pushBatch(sub, { kind: "changes", mutation: event.mutation, changes }, emission)
    }
  }

  private nextBatch(sub: WatchSubscription): Promise<IteratorResult<WatchBatch>> {
    if (sub.queue.length > 0) {
      const batch = sub.queue.shift()!
      if (batch === sub.unread) sub.unread = undefined
      sub.queuedBytes = Math.max(0, sub.queuedBytes - estimateBatchBytes(batch))
      return Promise.resolve({ value: batch, done: false })
    }
    if (sub.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => {
      sub.waiters.push(resolve)
    })
  }

  private pushOverflowGap(sub: WatchSubscription): void {
    if (sub.closed) return
    if (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!
      resolve({ value: { kind: "gap", reason: "overflow" }, done: false })
      wakeWatch(sub)
      return
    }
    // An unread gap already covers this loss. Once it is read, the next loss needs its own.
    if (sub.queue.at(-1)?.kind !== "gap") {
      clearQueue(sub)
      const gap: GapBatch = { kind: "gap", reason: "overflow" }
      sub.queue.push(gap)
      sub.queuedBytes = estimateBatchBytes(gap)
    }
    wakeWatch(sub)
  }

  /** Queue or hand over `batch`. The wake comes last: the watcher may start the next change in it. */
  private pushBatch(
    sub: WatchSubscription,
    batch: Exclude<WatchBatch, GapBatch>,
    emission?: Emission,
  ): void {
    if (sub.closed) return
    const size = estimateBatchBytes(batch)
    if (batch.kind === "changes" && size > sub.maxQueuedBytes) {
      this.pushOverflowGap(sub)
      return
    }
    if (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!
      resolve({ value: batch, done: false })
      wakeWatch(sub)
      return
    }
    if (sub.queue.length >= sub.maxQueuedBatches || sub.queuedBytes + size > sub.maxQueuedBytes) {
      this.pushOverflowGap(sub)
      return
    }
    sub.queue.push(batch)
    sub.queuedBytes += size
    if (batch.kind === "changes" && emission?.event.coalesceStream !== undefined) {
      sub.unread = batch
      emission.queued.add(sub)
    }
    wakeWatch(sub)
  }

  private async captureProjectionSnapshot(event: MutationWatchEvent): Promise<ParentLinkSnapshot> {
    if (
      event.kind === WatchChangeKind.RENAME ||
      (event.parentInode !== undefined && event.name !== undefined)
    ) {
      return { parentLinks: undefined, truncated: false }
    }
    const res = await event.driver.getParentLinks(event.inode, MAX_FANOUT_LINKS)
    return { parentLinks: res.links, truncated: res.truncated }
  }

  private async projectFromSnapshot(
    sub: WatchSubscription,
    event: MutationWatchEvent,
    snapshot: { readonly parentLinks: readonly ParentLink[] | undefined },
  ): Promise<WatchChange[] | "overflow"> {
    if (sub.inodeTarget) return projectInode(sub.rootInode, event)
    if (event.inode !== sub.rootInode && sub.isCoveredInView?.(event.inode)) {
      return []
    }
    if (event.kind === WatchChangeKind.RENAME) {
      return this.projectRename(sub, event)
    }
    if (event.parentInode !== undefined && event.name !== undefined) {
      const rel = await this.relativePathUnderRoot(sub, event.parentInode, event.name)
      if (!rel) return []
      return [{ kind: event.kind, entryKind: event.entryKind, path: rel, file: event.file }]
    }
    const links = snapshot.parentLinks ?? []
    const changes: WatchChange[] = []
    let bytes = 32
    for (const link of links) {
      const rel = await this.relativePathUnderRoot(sub, link.parent, link.name)
      if (!rel) continue
      bytes += CHANGE_FIXED_BYTES + rel.byteLength
      if (bytes > sub.maxQueuedBytes) return "overflow"
      changes.push({ kind: event.kind, entryKind: event.entryKind, path: rel, file: event.file })
    }
    return changes
  }

  private async projectRename(
    sub: WatchSubscription,
    event: MutationWatchEvent,
  ): Promise<WatchChange[]> {
    const fromPath =
      event.fromParentInode !== undefined && event.fromName !== undefined
        ? await this.relativePathUnderRoot(sub, event.fromParentInode, event.fromName)
        : undefined
    const toPath =
      event.parentInode !== undefined && event.name !== undefined
        ? await this.relativePathUnderRoot(sub, event.parentInode, event.name)
        : undefined
    const out: WatchChange[] = []
    pushRenameTransition(out, fromPath, toPath, event.entryKind, event.file)
    if (event.exchanged) {
      pushRenameTransition(out, toPath, fromPath, event.exchanged.entryKind, event.exchanged.file)
    }
    return out
  }

  /** Climb directory parent pointers from `parentInode` to `sub.rootInode` without depth cap. */
  private async relativePathUnderRoot(
    sub: WatchSubscription,
    parentInode: InodeId,
    leafName: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    if (!sub.recursive && parentInode !== sub.rootInode) return undefined
    const parts: Uint8Array[] = [leafName]
    const visited = new Set<InodeId>()
    let cur = parentInode
    while (!visited.has(cur)) {
      if (cur === sub.rootInode) {
        parts.reverse()
        return joinPathComponents(parts, false)
      }
      if (sub.isCoveredInView?.(cur)) return undefined
      visited.add(cur)
      const parent = await sub.driver.getDirectoryParent(cur)
      if (!parent) return undefined
      parts.push(parent.name)
      cur = parent.parent
    }
    return undefined
  }
}

/** Whether some path watch did not get this change by having its unread batch extended. */
function awaitedByPathWatch(volume: VolumeWatches, emission: Emission): boolean {
  let awaited = volume.index.pathWatches
  for (const sub of emission.queued) if (!sub.inodeTarget) awaited--
  return awaited > 0
}

/** The watches still to receive `emission`, in the order they were opened. */
function mutationTargets(
  volume: VolumeWatches,
  emission: Emission,
  snapshot: ParentLinkSnapshot,
): WatchSubscription[] {
  const { event, queued, nextWatchId } = emission
  const inodes = new Set([event.inode])
  if (event.exchanged) inodes.add(event.exchanged.inode)
  const reached = snapshot.truncated
    ? volume.index.reachedAnywhere(inodes)
    : volume.index.reachedBy(inodes, changedFolders(event, snapshot.parentLinks))
  const targets = reached.filter((sub) => sub.id < nextWatchId && !queued.has(sub))
  targets.sort((a, b) => a.id - b.id)
  return targets
}

function changedFolders(
  event: MutationWatchEvent,
  links: readonly ParentLink[] | undefined,
): Set<InodeId> {
  const folders = new Set(links?.map((link) => link.parent))
  if (event.parentInode !== undefined) folders.add(event.parentInode)
  if (event.fromParentInode !== undefined) folders.add(event.fromParentInode)
  return folders
}

/** Changes of one followed identity carry an empty path: the watcher already names the node. */
function projectInode(inode: InodeId, event: MutationWatchEvent): WatchChange[] {
  const out: WatchChange[] = []
  if (event.inode === inode) {
    out.push({ kind: event.kind, entryKind: event.entryKind, path: EMPTY_PATH, file: event.file })
  }
  const exchanged = event.exchanged
  if (exchanged?.inode === inode) {
    out.push({
      kind: WatchChangeKind.RENAME,
      entryKind: exchanged.entryKind,
      path: EMPTY_PATH,
      file: exchanged.file,
    })
  }
  return out
}

function pushRenameTransition(
  out: WatchChange[],
  fromPath: Uint8Array | undefined,
  toPath: Uint8Array | undefined,
  entryKind: NodeKind,
  file: FileIdentity,
): void {
  if (fromPath && toPath) {
    out.push({ kind: WatchChangeKind.RENAME, entryKind, path: toPath, from: fromPath, file })
    return
  }
  if (fromPath) {
    out.push({ kind: WatchChangeKind.REMOVE, entryKind, path: fromPath, file })
    return
  }
  if (toPath) {
    out.push({ kind: WatchChangeKind.CREATE, entryKind, path: toPath, file })
  }
}
