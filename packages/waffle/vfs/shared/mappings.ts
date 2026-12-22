import { FileSeal, MMAP_SHARED_PAGE_MASK } from "../../core/wasi/memfd-seals.js"
import { memoryViews } from "../../core/memory-views.js"
import { NodeKinds } from "../../core/node-kinds.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsOpenFile } from "../ofd.js"
import { type TmpfsActiveMapping, type TmpfsDriver } from "../tmpfs.js"
import type { ContextKey, InodeId, MountId } from "../types.js"

const MappingState = Object.freeze({
  ACTIVE: 0,
  SUPERSEDED: 1,
  DETACHED: 2,
} as const)
type MappingStateValue = (typeof MappingState)[keyof typeof MappingState]

/** Result of requesting a producer process's shared `WebAssembly.Memory` from the page. */
export interface ProducerMemoryAttachment {
  readonly memory: WebAssembly.Memory
  readonly attachSeq: number
}

export interface SharedMappingHost {
  /** Lazily obtain `contextKey`'s shared `WebAssembly.Memory` from the owning page. */
  requestProducerMemory(contextKey: ContextKey): Promise<ProducerMemoryAttachment | undefined>
  /** Acknowledge to the page that `waffle-fs` dropped all references to `attachSeq`'s memory. */
  notifyProducerMemoryDetached(contextKey: ContextKey, attachSeq: number): void
}

/** Pinned read handle over an active `MAP_SHARED` extent; caller MUST invoke `release()` promptly. */
export interface PinnedSharedMapping {
  readonly length: number
  readBytes(offset: number, into: Uint8Array, length: number): void
  release(): void
}

interface ProducerMemoryState {
  memory: WebAssembly.Memory | undefined
  attachSeq: number
  readonly activeIds: Set<number>
  readonly supersededIds: Set<number>
  retiring: boolean
  pendingOps: number
  chain: Promise<void>
}

class ManagedSharedMapping implements TmpfsActiveMapping {
  state: MappingStateValue = MappingState.ACTIVE
  switching = false
  detaching = false
  pinCount = 0
  private readonly unpinWaiters: (() => void)[] = []
  private readonly stateWaiters: (() => void)[] = []

  constructor(
    readonly id: number,
    readonly producer: ContextKey,
    readonly mountId: MountId,
    readonly driver: TmpfsDriver,
    readonly inode: InodeId,
    readonly addr: number,
    readonly length: number,
    readonly generation: number,
    readonly reservedBytes: number,
    private readonly memoryRef: () => WebAssembly.Memory | undefined,
  ) {}

  get pinned(): boolean {
    return this.pinCount > 0
  }

  get fenced(): boolean {
    return this.switching || this.detaching || this.state !== MappingState.ACTIVE
  }

  readBytes(offset: number, into: Uint8Array, length: number): void {
    if (length === 0) return
    const view = this.currentView()
    into.set(view.subarray(this.addr + offset, this.addr + offset + length), 0)
  }

  writeBytes(offset: number, src: Uint8Array): void {
    if (src.byteLength === 0) return
    const view = this.currentView()
    view.set(src, this.addr + offset)
  }

  zeroRange(offset: number, length: number): void {
    if (length <= 0) return
    const view = this.currentView()
    view.fill(0, this.addr + offset, this.addr + offset + length)
  }

  pin(): PinnedSharedMapping {
    this.pinCount++
    let released = false
    return {
      length: this.length,
      readBytes: (offset, into, length) => this.readBytes(offset, into, length),
      release: () => {
        if (released) return
        released = true
        this.pinCount = Math.max(0, this.pinCount - 1)
        if (this.pinCount === 0) this.wakeUnpinWaiters()
      },
    }
  }

  waitUnpinned(): Promise<void> {
    if (this.pinCount === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.unpinWaiters.push(resolve)
    })
  }

  waitStateChange(): Promise<void> {
    if (!this.fenced) return Promise.resolve()
    return new Promise((resolve) => {
      this.stateWaiters.push(resolve)
    })
  }

  notifyStateChange(): void {
    const waiters = this.stateWaiters.splice(0)
    for (const wake of waiters) wake()
  }

  private wakeUnpinWaiters(): void {
    const waiters = this.unpinWaiters.splice(0)
    for (const wake of waiters) wake()
  }

  private currentView(): Uint8Array {
    const memory = this.memoryRef()
    if (!memory) throw new VfsErrnoError(Errno.EIO, "Shared mapping backing memory is detached")
    const bytes = memoryViews(memory).bytes()
    if (this.addr + this.length > bytes.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Shared mapping exceeds guest linear memory")
    }
    return bytes
  }
}

/**
 * Single-active-mapping copy-on-grow `MAP_SHARED` manager owned by `waffle-fs`.
 * Guest `WebAssembly.Memory` / `SharedArrayBuffer` references never leave this manager.
 */
export class SharedMappingManager {
  private readonly producers = new Map<ContextKey, ProducerMemoryState>()
  private readonly activeById = new Map<number, ManagedSharedMapping>()
  private readonly supersededOwner = new Map<number, ContextKey>()
  private nextMappingId = 1

  constructor(
    private readonly engine: VfsEngine,
    private readonly host?: SharedMappingHost,
  ) {}

  /** Includes producers with an attach or copy-out still pending. */
  hasProducer(contextKey: ContextKey): boolean {
    return this.producers.has(contextKey)
  }

  /** Directly bind a producer memory in unit tests without a page round-trip. */
  bindProducerMemoryForTest(
    contextKey: ContextKey,
    memory: WebAssembly.Memory,
    attachSeq = 1,
  ): void {
    const state = this.ensureProducer(contextKey)
    state.memory = memory
    state.attachSeq = attachSeq
    state.retiring = false
  }

  /**
   * Attach or copy-on-grow a writable `MAP_SHARED` extent `[addr, addr + length)` for `file`
   * at `offset === 0n`. Returns the newly issued `mappingId`.
   */
  async attach(
    contextKey: ContextKey,
    file: VfsOpenFile,
    addr: number,
    length: number,
    offset: bigint,
  ): Promise<number> {
    validateAttachGeometry(addr, length, offset)
    const driver = this.engine.resolveTmpfsDriver(file.mountId)
    if (!driver) {
      throw new VfsErrnoError(Errno.ENOTSUP, "MAP_SHARED requires a tmpfs or memfd regular file")
    }
    return this.runProducerSerialized(contextKey, (producer) =>
      this.attachSerialized(contextKey, producer, driver, file, addr, length),
    )
  }

  private async attachSerialized(
    contextKey: ContextKey,
    producer: ProducerMemoryState,
    driver: TmpfsDriver,
    file: VfsOpenFile,
    addr: number,
    length: number,
  ): Promise<number> {
    if (producer.retiring) {
      throw new VfsErrnoError(Errno.ECANCELED, "Producer process is retiring")
    }
    const memory = await this.ensureProducerMemory(contextKey, producer)
    const view = memoryViews(memory).bytes()
    if (addr + length > view.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Shared mapping range exceeds guest linear memory")
    }
    const inspected = inspectAttachTarget(driver, file.inode)
    const existing = asManagedMapping(inspected.activeMapping)
    assertNoAddressOverlap(this.activeById, producer.activeIds, addr, length, existing?.id)
    if (!existing) {
      return this.attachFresh(contextKey, producer, file.mountId, file.inode, addr, length, view)
    }
    return this.copyOnGrow(contextKey, producer, driver, file.inode, existing, addr, length)
  }

  /** Detach a `mappingId` (retiring superseded handles silently or copying out active bytes). */
  async detach(contextKey: ContextKey, mappingId: number): Promise<void> {
    return this.runProducerSerialized(contextKey, async (producer) => {
      const supersededBy = this.supersededOwner.get(mappingId)
      if (supersededBy === contextKey) {
        this.supersededOwner.delete(mappingId)
        producer.supersededIds.delete(mappingId)
        return
      }
      const mapping = this.activeById.get(mappingId)
      if (!mapping || mapping.producer !== contextKey) {
        throw new VfsErrnoError(Errno.EINVAL, "Unknown shared mapping id")
      }
      await this.detachActiveMapping(producer, mapping)
    })
  }

  /**
   * Quiesce, copy out all active mappings of `contextKey` back to tmpfs, drop `WebAssembly.Memory`
   * references, and acknowledge detach to the page so `SharedGuestBacking` can retire.
   */
  async retireProducer(contextKey: ContextKey): Promise<void> {
    const existing = this.producers.get(contextKey)
    if (!existing) return
    existing.retiring = true
    await this.runProducerSerialized(contextKey, (producer) =>
      this.retireProducerSerialized(producer),
    )
  }

  private async retireProducerSerialized(producer: ProducerMemoryState): Promise<void> {
    try {
      await this.detachAllActiveMappings(producer)
    } finally {
      for (const id of Array.from(producer.supersededIds)) {
        this.supersededOwner.delete(id)
      }
      producer.supersededIds.clear()
    }
  }

  private async detachAllActiveMappings(producer: ProducerMemoryState): Promise<void> {
    for (const id of Array.from(producer.activeIds)) {
      const mapping = this.activeById.get(id)
      if (!mapping) {
        producer.activeIds.delete(id)
        continue
      }
      await this.detachActiveMapping(producer, mapping).catch(() => undefined)
    }
  }

  /** Retire every active producer on VFS kernel shutdown/disposal. */
  async disposeAll(): Promise<void> {
    const keys = Array.from(this.producers.keys())
    for (const key of keys) {
      await this.retireProducer(key)
    }
  }

  /**
   * Pin an inode's active `MAP_SHARED` mapping if one exists (waiting out an in-progress switch or
   * detach). Returns `undefined` when the inode is backed by ordinary tmpfs storage.
   */
  async pinForRead(driver: TmpfsDriver, inode: InodeId): Promise<PinnedSharedMapping | undefined> {
    for (;;) {
      const mapping = asManagedMapping(driver.tryInspectSharedMapping(inode)?.activeMapping)
      if (!mapping) return undefined
      if (!mapping.fenced) return mapping.pin()
      await mapping.waitStateChange()
    }
  }

  private async attachFresh(
    contextKey: ContextKey,
    producer: ProducerMemoryState,
    mountId: MountId,
    inode: InodeId,
    addr: number,
    length: number,
    view: Uint8Array,
  ): Promise<number> {
    const driver = this.engine.retainTmpfsMountRef(mountId)
    if (!driver) {
      throw new VfsErrnoError(Errno.ENOTSUP, "MAP_SHARED requires a tmpfs or memfd regular file")
    }
    const budget = driver.getBudget()
    let budgetReserved = false
    try {
      budget.reserve(length)
      budgetReserved = true
      driver.copyInitialToMapping(
        inode,
        length,
        (offset, src) => view.set(src, addr + offset),
        (offset, count) => view.fill(0, addr + offset, addr + offset + count),
      )
      const id = this.nextMappingId++
      const mapping = new ManagedSharedMapping(
        id,
        contextKey,
        mountId,
        driver,
        inode,
        addr,
        length,
        1,
        length,
        () => producer.memory,
      )
      driver.setActiveMapping(inode, mapping)
      driver.dropMappedPages(inode, length)
      this.activeById.set(id, mapping)
      producer.activeIds.add(id)
      return id
    } catch (error) {
      if (budgetReserved) budget.release(length)
      await this.engine.releaseTmpfsMountRef(mountId).catch(() => undefined)
      throw error
    }
  }

  private async copyOnGrow(
    contextKey: ContextKey,
    producer: ProducerMemoryState,
    driver: TmpfsDriver,
    inode: InodeId,
    existing: ManagedSharedMapping,
    addr: number,
    length: number,
  ): Promise<number> {
    if (existing.producer !== contextKey) {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        "Concurrent MAP_SHARED alias from another producer is unsupported",
      )
    }
    if (length < existing.length) {
      throw new VfsErrnoError(Errno.EINVAL, "MAP_SHARED copy-on-grow cannot shrink mapping length")
    }
    existing.switching = true
    try {
      while (existing.pinCount > 0) {
        await existing.waitUnpinned()
      }
      if (producer.retiring || !producer.memory) {
        throw new VfsErrnoError(Errno.ECANCELED, "Producer process retired during remap")
      }
      const latest = inspectAttachTarget(driver, inode)
      if (latest.activeMapping !== existing) {
        throw new VfsErrnoError(Errno.EAGAIN, "Shared mapping changed concurrently")
      }
      const view = memoryViews(producer.memory).bytes()
      if (addr + length > view.byteLength) {
        throw new VfsErrnoError(Errno.EINVAL, "Shared mapping range exceeds guest linear memory")
      }
      const budget = driver.getBudget()
      // Charge old and new copy-out ranges concurrently; failure leaves `existing` completely intact.
      budget.reserve(length)
      try {
        copyGrowContents(driver, inode, latest.record.size, existing, addr, length, view)
        const id = this.nextMappingId++
        const nextMapping = new ManagedSharedMapping(
          id,
          contextKey,
          existing.mountId,
          driver,
          inode,
          addr,
          length,
          existing.generation + 1,
          length,
          () => producer.memory,
        )
        driver.setActiveMapping(inode, nextMapping)
        driver.dropMappedPages(inode, length)
        existing.state = MappingState.SUPERSEDED
        this.activeById.delete(existing.id)
        producer.activeIds.delete(existing.id)
        this.supersededOwner.set(existing.id, contextKey)
        producer.supersededIds.add(existing.id)
        this.activeById.set(id, nextMapping)
        producer.activeIds.add(id)
        budget.release(existing.reservedBytes)
        return id
      } catch (error) {
        budget.release(length)
        throw error
      }
    } finally {
      existing.switching = false
      existing.notifyStateChange()
    }
  }

  private async detachActiveMapping(
    producer: ProducerMemoryState,
    mapping: ManagedSharedMapping,
  ): Promise<void> {
    if (mapping.state !== MappingState.ACTIVE) return
    mapping.detaching = true
    try {
      while (mapping.pinCount > 0) {
        await mapping.waitUnpinned()
      }
      if (mapping.state !== MappingState.ACTIVE) return
      await this.finishActiveDetach(producer, mapping)
    } finally {
      mapping.detaching = false
      mapping.notifyStateChange()
    }
  }

  private async finishActiveDetach(
    producer: ProducerMemoryState,
    mapping: ManagedSharedMapping,
  ): Promise<void> {
    let budgetAccounted = false
    try {
      const inspected = mapping.driver.tryInspectSharedMapping(mapping.inode)
      if (inspected && producer.memory) {
        const currentSize = inspected.record.size
        const liveLen = currentSize < BigInt(mapping.length) ? Number(currentSize) : mapping.length
        budgetAccounted = true
        mapping.driver.copyInFromMapping(
          mapping.inode,
          liveLen,
          (offset, into, len) => mapping.readBytes(offset, into, len),
          mapping.reservedBytes,
        )
      }
    } finally {
      if (!budgetAccounted) mapping.driver.getBudget().release(mapping.reservedBytes)
      mapping.state = MappingState.DETACHED
      mapping.driver.setActiveMapping(mapping.inode, undefined)
      this.activeById.delete(mapping.id)
      producer.activeIds.delete(mapping.id)
      await this.engine.releaseTmpfsMountRef(mapping.mountId).catch(() => undefined)
    }
  }

  private async ensureProducerMemory(
    contextKey: ContextKey,
    producer: ProducerMemoryState,
  ): Promise<WebAssembly.Memory> {
    if (producer.memory) return producer.memory
    if (!this.host) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Producer has no shared WebAssembly.Memory")
    }
    const attached = await this.host.requestProducerMemory(contextKey)
    if (!attached) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Producer has no shared WebAssembly.Memory")
    }
    if (producer.retiring) {
      this.host.notifyProducerMemoryDetached(contextKey, attached.attachSeq)
      throw new VfsErrnoError(Errno.ECANCELED, "Producer process retired while attaching memory")
    }
    producer.memory = attached.memory
    producer.attachSeq = attached.attachSeq
    return attached.memory
  }

  private finishProducerOperation(contextKey: ContextKey, producer: ProducerMemoryState): void {
    try {
      // The page needs its receipt at the last unmap, even if another attach is queued.
      if (producer.activeIds.size === 0) this.dropProducerMemory(contextKey, producer)
    } finally {
      producer.pendingOps--
      // Keep the retirement fence for every operation admitted on this chain.
      if (producer.pendingOps === 0) producer.retiring = false
      if (
        producer.pendingOps === 0 &&
        producer.activeIds.size === 0 &&
        producer.supersededIds.size === 0 &&
        !producer.retiring
      ) {
        this.producers.delete(contextKey)
      }
    }
  }

  private dropProducerMemory(contextKey: ContextKey, producer: ProducerMemoryState): void {
    if (!producer.memory) return
    const attachSeq = producer.attachSeq
    producer.memory = undefined
    producer.attachSeq = 0
    this.host?.notifyProducerMemoryDetached(contextKey, attachSeq)
  }

  private ensureProducer(contextKey: ContextKey): ProducerMemoryState {
    let state = this.producers.get(contextKey)
    if (!state) {
      state = {
        memory: undefined,
        attachSeq: 0,
        activeIds: new Set(),
        supersededIds: new Set(),
        retiring: false,
        pendingOps: 0,
        chain: Promise.resolve(),
      }
      this.producers.set(contextKey, state)
    }
    return state
  }

  private runProducerSerialized<T>(
    contextKey: ContextKey,
    fn: (producer: ProducerMemoryState) => Promise<T>,
  ): Promise<T> {
    const state = this.ensureProducer(contextKey)
    state.pendingOps++
    const next = state.chain.then(async () => {
      try {
        return await fn(state)
      } finally {
        this.finishProducerOperation(contextKey, state)
      }
    })
    state.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

function validateAttachGeometry(addr: number, length: number, offset: bigint): void {
  if (offset !== 0n) {
    throw new VfsErrnoError(Errno.EINVAL, "MAP_SHARED requires offset 0")
  }
  if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(length) || addr < 0 || length <= 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid MAP_SHARED address or length")
  }
  if ((addr & MMAP_SHARED_PAGE_MASK) !== 0 || (length & MMAP_SHARED_PAGE_MASK) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "MAP_SHARED addr and length must be 65536-byte aligned")
  }
}

function inspectAttachTarget(driver: TmpfsDriver, inode: InodeId) {
  const inspected = driver.inspectSharedMapping(inode)
  if (inspected.record.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "MAP_SHARED requires a regular file")
  }
  if (inspected.record.inodeSealed) {
    throw new VfsErrnoError(Errno.EPERM, "Cannot create writable MAP_SHARED on sealed inode")
  }
  if ((inspected.fileSeals & (FileSeal.WRITE | FileSeal.FUTURE_WRITE)) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File is sealed against writable MAP_SHARED mappings")
  }
  if (inspected.semaphore) {
    throw new VfsErrnoError(Errno.EBUSY, "A named semaphore already holds the file")
  }
  return inspected
}

function assertNoAddressOverlap(
  activeById: ReadonlyMap<number, ManagedSharedMapping>,
  producerActiveIds: ReadonlySet<number>,
  addr: number,
  length: number,
  ignoreId: number | undefined,
): void {
  const end = addr + length
  for (const id of producerActiveIds) {
    if (id === ignoreId) continue
    const other = activeById.get(id)
    if (!other) continue
    if (addr < other.addr + other.length && end > other.addr) {
      throw new VfsErrnoError(Errno.EINVAL, "MAP_SHARED range overlaps another active mapping")
    }
  }
}

function copyGrowContents(
  driver: TmpfsDriver,
  inode: InodeId,
  fileSize: bigint,
  existing: ManagedSharedMapping,
  newAddr: number,
  newLen: number,
  view: Uint8Array,
): void {
  const fileLimit = fileSize < BigInt(newLen) ? Number(fileSize) : newLen
  const livePrefix = Math.min(existing.length, fileLimit)
  if (livePrefix > 0 && newAddr !== existing.addr) {
    view.copyWithin(newAddr, existing.addr, existing.addr + livePrefix)
  }
  let filledThrough = livePrefix
  if (fileLimit > existing.length) {
    const tailLen = fileLimit - existing.length
    driver.copyRangeFromPages(inode, BigInt(existing.length), tailLen, (offset, src) => {
      view.set(src, newAddr + existing.length + offset)
    })
    filledThrough = fileLimit
  }
  if (filledThrough < newLen) {
    view.fill(0, newAddr + filledThrough, newAddr + newLen)
  }
}

function asManagedMapping(
  mapping: TmpfsActiveMapping | undefined,
): ManagedSharedMapping | undefined {
  return mapping instanceof ManagedSharedMapping ? mapping : undefined
}
