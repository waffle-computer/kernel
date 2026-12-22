import { ReserveGrowthError, type ReserveSize } from "./reserve-file.js"
import { bytesEqual } from "../bytes.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import type { StorageErrorDetail } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { BLOCK_SIZE } from "../types.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js"
import { CorruptDiskError, OPEN_INTENT_BYTES, type BlockAddress } from "./format.js"
import { OpfsIoErrorCode, opfsIoError } from "./opfs-io-errors.js"
import type { OpfsIoRequest, OpfsIoResponse } from "./opfs-io-worker.js"
import { OpfsIoKind } from "./opfs-layout.js"
import { raceAbort } from "./opfs-probe.js"
import {
  META_ONLY_OPFS_HANDLES,
  MIN_RUNTIME_OPFS_HANDLES,
  MAX_RUNTIME_OPFS_HANDLES,
  OpfsMessage,
  type OpfsDiskSignal,
  type OpfsNotice,
} from "./opfs-messages.js"
import { StorageGate, StorageGateState } from "./storage-gate.js"
import { unprovenStopError } from "./workspace-lock.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"

/** A request as a disk method builds it: the disk numbers it and stamps its incarnation. */
type OpfsIoBody = OpfsIoRequest extends infer Request
  ? Request extends OpfsIoRequest
    ? Omit<Request, "id" | "incarnation">
    : never
  : never

/** What a parked disk found when it opened its volume again. */
export const ReattachVerdict = Object.freeze({
  /** `meta` still holds the token it held at `detach()`: nobody changed the volume. */
  RESUMED: "resumed",
  /** Another token, or none: another owner may have changed the volume. */
  SUPERSEDED: "superseded",
  /** The volume is gone. */
  STORAGE_LOST: "storage-lost",
} as const)
export type ReattachVerdict = (typeof ReattachVerdict)[keyof typeof ReattachVerdict]

function freshOpenToken(): ArrayBuffer {
  return crypto.getRandomValues(new Uint8Array(OPEN_INTENT_BYTES)).buffer
}

export interface OpfsExtentDiskOptions {
  readonly port: MessagePort
  readonly dirName: string
  readonly incarnation: number
  readonly create?: boolean
  readonly readOnly?: boolean
  readonly maxHandles: number
  /** How long each sync handle open waits for another handle on its file to let go. */
  readonly handoffMs: number
  /**
   * Until `endStartup()`: a sync handle open found its file held and is waiting. Later waits are
   * silent.
   */
  readonly onHandoffWait?: (detail: StorageErrorDetail) => void
  /**
   * The I/O Worker found the volume's storage cleared or replaced under its open handles. Every
   * later request fails with `error`. Reported once.
   */
  readonly onStorageLost?: (error: Error) => void
  /** The I/O Worker answered a request or finished a storage call inside one. */
  readonly onProgress?: () => void
  /** Cancels the handshake. The page tracks the grant until worker exit. */
  readonly signal?: AbortSignal
}

/**
 * Kernel-worker client for the sibling OPFS I/O Worker (Spec Sections 3, 6.2, 7.1).
 * Never calls FileSystemSyncAccessHandle on the kernel thread; transfers bounded
 * 4 KiB block buffers asynchronously over a dedicated MessagePort.
 */
export class OpfsExtentDisk implements ExtentDisk {
  readonly backend = "opfs" as const
  readonly readOnly: boolean
  private _initialMetaSlots: readonly [Uint8Array, Uint8Array] | undefined

  private readonly port: MessagePort
  private readonly volume: Pick<OpfsExtentDiskOptions, "dirName" | "maxHandles" | "handoffMs">
  /** Stamped on each request as it leaves the gate; a reattach that opens moves to the next one. */
  private incarnation: number
  /** Closed while the volume is parked: requests wait here, never at a detached I/O Worker. */
  private readonly gate = new StorageGate()
  /** The open-intent token `meta` held when the volume detached. */
  private detachedToken: Uint8Array | undefined
  private readonly pending = new Map<
    number,
    { resolve: (res: OpfsIoResponse) => void; reject: (err: Error) => void }
  >()
  private nextId = 1
  private closed = false
  private _faulted = false
  /** Terminal I/O-worker loss: every pending and later request rejects with it. */
  private lost: Error | undefined
  /** Until `endStartup()`, handoff waits are reported and a spent budget fails the startup. */
  private onHandoffWait: ((detail: StorageErrorDetail) => void) | undefined
  private starting = true
  private onStorageLost: ((error: Error) => void) | undefined
  private readonly onProgress: (() => void) | undefined
  private _storageLoss: VfsOwnerLostError | undefined

  private constructor(options: OpfsExtentDiskOptions, readOnly: boolean) {
    const { port, dirName, maxHandles, handoffMs } = options
    this.port = port
    this.volume = { dirName, maxHandles, handoffMs }
    this.incarnation = options.incarnation
    this.readOnly = readOnly
    this.onHandoffWait = options.onHandoffWait
    this.onStorageLost = options.onStorageLost
    this.onProgress = options.onProgress
    this.port.onmessage = (event: MessageEvent<OpfsIoResponse | OpfsNotice>) => {
      const msg = event.data
      if ("type" in msg) {
        this.notice(msg)
        return
      }
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      entry.resolve(msg)
      this.onProgress?.()
    }
    this.port.onmessageerror = () => {
      this.fail(new VfsErrnoError(Errno.EIO, "OPFS I/O worker sent an unreadable message"))
    }
    // Browsers that report a closed entangled port: the I/O worker or its port went away.
    this.port.addEventListener("close", () => {
      if (!this.closed) this.fail(new VfsErrnoError(Errno.EIO, "OPFS I/O worker port closed"))
    })
  }

  /**
   * Latch the loss of the OPFS I/O worker: reject every pending request and every later one,
   * so no disk operation waits on a worker that can no longer answer.
   */
  fail(error: Error): void {
    if (this.lost) return
    this.lost = error
    this._faulted = true
    const answer = this._storageLoss ?? error
    this.gate.fail(answer)
    this.abortHandoff()
    for (const entry of this.pending.values()) entry.reject(answer)
    this.pending.clear()
  }

  get faulted(): boolean {
    return this._faulted
  }

  /** The volume's storage, or else its I/O Worker, is gone: every later request fails with this. */
  get loss(): Error | undefined {
    return this._storageLoss ?? this.lost
  }

  /** True once close() or the page's retirement ended the disk. */
  get closing(): boolean {
    return this.closed
  }

  /** Requests wait at the closed gate: the volume is parked, or about to be. */
  get holding(): boolean {
    return this.gate.state === StorageGateState.CLOSED
  }

  waitIfParked(): Promise<void> | undefined {
    return this.gate.waitIfClosed()
  }

  get initialMetaSlots(): readonly [Uint8Array, Uint8Array] | undefined {
    return this._initialMetaSlots
  }

  /**
   * End any wait on this disk's I/O worker for another handle to let go of a file, and fail
   * every later one at once with `ECANCELED`. Only an owner that is ending the disk calls this.
   */
  abortHandoff(): void {
    this.signal({ type: OpfsMessage.HANDOFF_ABORT })
  }

  /**
   * The volume is mounted. From now on a handoff wait is silent, and one that spends its budget
   * fails its request with `EIO` rather than `STORAGE_HANDOFF_TIMEOUT`.
   */
  endStartup(): void {
    this.starting = false
    this.onHandoffWait = undefined
  }

  static async open(options: OpfsExtentDiskOptions): Promise<OpfsExtentDisk> {
    const readOnly = Boolean(options.readOnly)
    const create = options.create ?? !readOnly
    if (readOnly && create) {
      throw new VfsErrnoError(Errno.EROFS, "Cannot open read-only OPFS volume with create: true")
    }
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new VfsErrnoError(Errno.ECANCELED, "OPFS open cancelled")
    }
    const { maxHandles } = options
    const minHandles = readOnly ? META_ONLY_OPFS_HANDLES : MIN_RUNTIME_OPFS_HANDLES
    if (
      !Number.isInteger(maxHandles) ||
      maxHandles < minHandles ||
      maxHandles > MAX_RUNTIME_OPFS_HANDLES
    ) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid OPFS handle grant")
    }
    const disk = new OpfsExtentDisk(options, readOnly)
    const onAbort = () => {
      const reason = options.signal?.reason
      disk.fail(
        reason instanceof Error
          ? reason
          : new VfsErrnoError(Errno.ECANCELED, "OPFS open cancelled"),
      )
    }
    options.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      if (options.signal?.aborted) onAbort()
      const res = await disk.post(disk.openRequest(create), [])
      if (
        res.slots &&
        res.slots[0].byteLength === BLOCK_SIZE &&
        res.slots[1].byteLength === BLOCK_SIZE
      ) {
        disk._initialMetaSlots = [new Uint8Array(res.slots[0]), new Uint8Array(res.slots[1])]
      }
      return disk
    } finally {
      options.signal?.removeEventListener("abort", onAbort)
    }
  }

  async provisionExtent(extent: number): Promise<void> {
    this.assertWritable()
    await this.send({ kind: OpfsIoKind.PROVISION, extent })
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    this.assertOpen()
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Read buffer must be 4 KiB")
    }
    const res = await this.send({
      kind: OpfsIoKind.READ,
      extent: address.extent,
      block: address.block,
    })
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Short OPFS block read")
    }
    into.set(new Uint8Array(res.bytes), 0)
  }

  async readBatch(addresses: readonly BlockAddress[]): Promise<readonly Uint8Array[]> {
    this.assertOpen()
    if (addresses.length === 0) return []
    const res = await this.send({
      kind: OpfsIoKind.READ_BATCH,
      addresses: addresses.map((a) => ({ extent: a.extent, block: a.block })),
    })
    const expectedBytes = addresses.length * BLOCK_SIZE
    if (!res.bytes || res.bytes.byteLength !== expectedBytes) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Short OPFS batch block read")
    }
    const view = new Uint8Array(res.bytes)
    const out: Uint8Array[] = []
    for (let i = 0; i < addresses.length; i++) {
      out.push(view.slice(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE))
    }
    return out
  }

  async readAhead(
    address: BlockAddress,
    maxBlocks: number,
  ): Promise<readonly { readonly block: number; readonly bytes: Uint8Array }[]> {
    this.assertOpen()
    const res = await this.send({
      kind: OpfsIoKind.READ_AHEAD,
      extent: address.extent,
      startBlock: address.block,
      maxBlocks: Math.max(1, maxBlocks),
    })
    if (
      !res.bytes ||
      res.bytes.byteLength < BLOCK_SIZE ||
      res.bytes.byteLength % BLOCK_SIZE !== 0
    ) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Short OPFS read-ahead")
    }
    const view = new Uint8Array(res.bytes)
    const count = view.byteLength / BLOCK_SIZE
    const out: { readonly block: number; readonly bytes: Uint8Array }[] = []
    for (let i = 0; i < count; i++) {
      out.push({
        block: address.block + i,
        bytes: view.slice(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE),
      })
    }
    return out
  }

  async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    await this.writeBatch([{ address, bytes }])
  }

  async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    await this.sendWriteBatch(items)
  }

  async writeBatchCreatingExtents(
    items: readonly ExtentWriteBatchItem[],
    createExtents: readonly number[],
  ): Promise<void> {
    await this.sendWriteBatch(items, createExtents)
  }

  private async sendWriteBatch(
    items: readonly ExtentWriteBatchItem[],
    createExtents?: readonly number[],
  ): Promise<void> {
    this.assertWritable()
    if (items.length === 0) return
    const ordered = isSortedByAddress(items)
      ? items
      : items.toSorted(
          (a, b) => a.address.extent - b.address.extent || a.address.block - b.address.block,
        )
    const runs = coalesceWriteRuns(ordered)
    const transfer = runs.map((r) => r.bytes)
    await this.send(
      createExtents?.length
        ? { kind: OpfsIoKind.WRITE_RUNS, runs, createExtents }
        : { kind: OpfsIoKind.WRITE_RUNS, runs },
      transfer,
    )
  }

  async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    this.assertOpen()
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Meta buffer must be 4 KiB")
    }
    const res = await this.send({
      kind: OpfsIoKind.READ_META,
      slot,
    })
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Short OPFS meta read")
    }
    into.set(new Uint8Array(res.bytes), 0)
  }

  async publishRoot(expectedSequence: bigint, slot: 0 | 1, bytes: Uint8Array): Promise<void> {
    this.assertWritable()
    const slotCopy = new Uint8Array(bytes)
    await this.send(
      {
        kind: OpfsIoKind.PUBLISH_ROOT,
        expectedSequence: expectedSequence.toString(),
        slot,
        bytes: slotCopy.buffer,
      },
      [slotCopy.buffer],
    )
  }

  async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritable()
    await this.send({
      kind: OpfsIoKind.TRUNCATE_EXTENT,
      extent,
      blockCount,
    })
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.assertWritable()
    await this.send({
      kind: OpfsIoKind.RECLAIM_EXTENT,
      extent,
    })
  }

  async extentLengths(extents: readonly number[]): Promise<readonly number[]> {
    this.assertOpen()
    const { lengths } = await this.send({ kind: OpfsIoKind.EXTENT_LENGTHS, extents })
    if (lengths?.length !== extents.length) throw new Error("OPFS extent lengths missing")
    return lengths
  }

  async holdReserve(bytes?: ReserveSize): Promise<number> {
    this.assertWritable()
    const { reserved } = await this.send({ kind: OpfsIoKind.HOLD_RESERVE, bytes })
    if (reserved === undefined) throw new Error("OPFS reserve length missing")
    return reserved
  }

  /**
   * Read that the volume's storage is still its own. Report a loss as any request that finds the
   * storage gone does, and reject too when the storage could not be read, as while it is parked.
   * The check does not wait at a closed gate: a volume about to park may be what a clear waits for.
   */
  async check(): Promise<void> {
    this.assertOpen()
    await this.post({ kind: OpfsIoKind.CHECK }, [])
  }

  private notice(msg: OpfsNotice): void {
    if (msg.type === OpfsMessage.FAULTED) {
      this._faulted = true
      // Let the page finish the failed grant only after the driver can see the fault.
      this.signal({ type: OpfsMessage.FAULT_OBSERVED })
      return
    }
    if (msg.type === OpfsMessage.PROGRESS) {
      this.onProgress?.()
      return
    }
    this.onHandoffWait?.(msg.detail)
  }

  /** The page confirmed the I/O Worker stopped. A disk that lost its Worker keeps that loss. */
  markRetired(): void {
    if (this.lost) return
    this.end("OPFS disk retired")
  }

  /**
   * End the disk here; the I/O Worker is not asked to close its handles. The volume's handles
   * belong to its Worker, which the owner retires next: the browser releases every handle of a
   * stopped Worker at once, and the owner keeps the workspace lock until the page proves the stop.
   * Firefox spends a durable storage round trip on each `close()` of a sync access handle, so
   * closing a full handle cache one by one would delay every disposal. A request still in flight
   * fails; the commits it could belong to were never published. A disk that lost its Worker
   * rejects with that loss.
   */
  async close(): Promise<void> {
    // Only the first close reports a loss: a later one, or one after a loss that arrived once the
    // disk had ended, has nothing left to fail.
    if (this.closed) return
    this.end("OPFS disk closed")
    if (this.lost) throw this.loss
  }

  private end(message: string): void {
    if (this.closed) return
    this.closed = true
    const error = this.endedError(message)
    this.gate.fail(error)
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
    this.port.close()
  }

  /** Why a request the disk ends unanswered fails: the lost storage, else `EIO` with `message`. */
  private endedError(message: string): Error {
    return this._storageLoss ?? new VfsErrnoError(Errno.EIO, message)
  }

  /**
   * The volume's storage is gone: fail every waiting and later request through the gate, never
   * write again, and report it once. Requests past the gate get the same answer from the I/O
   * Worker.
   */
  private storageLost(message: string): VfsOwnerLostError {
    if (this._storageLoss) return this._storageLoss
    const error = new VfsOwnerLostError(message)
    this._storageLoss = error
    this._faulted = true
    this.gate.fail(error)
    this.onStorageLost?.(error)
    return error
  }

  private signal(message: OpfsDiskSignal): void {
    this.port.postMessage(message)
  }

  private assertOpen(): void {
    if (this.loss) throw this.loss
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "OPFS disk is closed")
  }

  private assertWritable(): void {
    this.assertOpen()
    if (this._faulted) {
      throw new VfsErrnoError(Errno.EIO, "OPFS volume faulted after flush failure; reopen required")
    }
    if (this.readOnly) throw new VfsErrnoError(Errno.EROFS, "OPFS disk is read-only")
  }

  /**
   * Hold the volume's requests at the gate and let those already sent settle. A `signal` that
   * aborts first opens the gate again and rejects: nothing was lost.
   */
  async closeGate(signal: AbortSignal): Promise<void> {
    try {
      await raceAbort(this.gate.close(), signal, "Storage park cancelled")
    } catch (error) {
      this.gate.open()
      throw error
    }
  }

  /** Let held requests leave: the volume never detached. */
  reopenGate(): void {
    this.gate.open()
  }

  /** Reject every request held at the gate, and every later one, with `error`. */
  failGate(error: Error): void {
    this.gate.fail(error)
  }

  /**
   * Let go of the volume behind a closed gate and keep the port: `DETACH` writes this
   * incarnation's token first when `stamp` asks and it has not yet, flushes touched extents and
   * closes every handle. Remembers the token `meta` then holds, for `reattach()`.
   */
  async detach(stamp: boolean): Promise<void> {
    this.assertOpen()
    const res = await this.post({ kind: OpfsIoKind.DETACH, stamp }, [])
    this.detachedToken = res.openToken && new Uint8Array(res.openToken)
  }

  /**
   * Open the detached volume again as the next incarnation, with `create: false` and without
   * writing. It resumes only when `meta` still holds the token it held at `detach()`; an absent
   * token never matches. The gate stays closed for the caller to open, so requests held there
   * leave with the new incarnation.
   */
  async reattach(): Promise<ReattachVerdict> {
    this.assertOpen()
    const expected = this.detachedToken
    this.detachedToken = undefined
    const incarnation = this.incarnation + 1
    // The I/O Worker takes the new incarnation only when `OPEN` succeeds, and so does the disk.
    const opening = this.post(this.openRequest(false), [], incarnation).then((res) => {
      this.incarnation = incarnation
      return res
    })
    let res: Extract<OpfsIoResponse, { ok: true }>
    try {
      res = await opening
    } catch (error) {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT)
        return ReattachVerdict.STORAGE_LOST
      throw error
    }
    const found = res.openToken && new Uint8Array(res.openToken)
    if (!expected || !found || !bytesEqual(found, expected)) return ReattachVerdict.SUPERSEDED
    return ReattachVerdict.RESUMED
  }

  private openRequest(create: boolean): OpfsIoBody {
    return {
      kind: OpfsIoKind.OPEN,
      ...this.volume,
      create,
      readOnly: this.readOnly,
      openToken: freshOpenToken(),
    }
  }

  /** Send through the gate: a parked volume holds the request until it reattaches. */
  private send(
    body: OpfsIoBody,
    transfer: Transferable[] = [],
  ): Promise<Extract<OpfsIoResponse, { ok: true }>> {
    return this.gate.pass(() => this.post(body, transfer))
  }

  /** Send now, past the gate: opens, detaches and storage checks. */
  private async post(
    body: OpfsIoBody,
    transfer: Transferable[],
    incarnation = this.incarnation,
  ): Promise<Extract<OpfsIoResponse, { ok: true }>> {
    if (this.lost) throw this.lost
    const id = this.nextId++
    const payload = { ...body, id, incarnation } as OpfsIoRequest
    const response = await new Promise<OpfsIoResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.port.postMessage(payload, transfer)
    })
    if (!response.ok) {
      if (response.fatalFault) this._faulted = true
      if (response.code === OpfsIoErrorCode.STORAGE_LOST) throw this.storageLost(response.message)
      if (!this.starting && response.code === OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT) {
        throw new VfsErrnoError(Errno.EIO, response.message)
      }
      const error = opfsIoError(response)
      if (!this.faulted && response.reserveBefore !== undefined)
        throw new ReserveGrowthError(response.reserveBefore, error)
      throw error
    }
    return response
  }
}

function isSortedByAddress(items: readonly ExtentWriteBatchItem[]): boolean {
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1]!.address
    const cur = items[i]!.address
    if (prev.extent > cur.extent) return false
    if (prev.extent === cur.extent && prev.block > cur.block) return false
  }
  return true
}

const MAX_WRITE_RUN_BLOCKS = 256 // 1 MiB max per contiguous OPFS write run

function coalesceWriteRuns(
  sorted: readonly ExtentWriteBatchItem[],
): { readonly extent: number; readonly startBlock: number; readonly bytes: ArrayBuffer }[] {
  const runs: {
    readonly extent: number
    readonly startBlock: number
    readonly bytes: ArrayBuffer
  }[] = []
  let i = 0
  while (i < sorted.length) {
    const first = sorted[i]!
    const extent = first.address.extent
    const startBlock = first.address.block
    let end = i + 1
    while (
      end < sorted.length &&
      end - i < MAX_WRITE_RUN_BLOCKS &&
      sorted[end]!.address.extent === extent &&
      sorted[end]!.address.block === startBlock + (end - i)
    ) {
      end++
    }
    const count = end - i
    const buf = new Uint8Array(count * BLOCK_SIZE)
    for (let j = 0; j < count; j++) {
      buf.set(sorted[i + j]!.bytes, j * BLOCK_SIZE)
    }
    runs.push({ extent, startBlock, bytes: buf.buffer })
    i = end
  }
  return runs
}

/** The kernel's end of the page's OPFS I/O Worker control channel. */
export interface PageOpfsControl {
  /**
   * Ask the page to stop its I/O Worker. The Worker's handles go only with it, so retirement
   * settles once the page proves the stop, and the workspace lock stays held until then. It
   * rejects with {@link unprovenStopError} once the page cannot prove the stop: the handles may
   * still be open, so the lock stays held. A stop whose `terminate()` threw is retried when the
   * page disposes, and settles then. A page that is gone took this kernel Worker, and the lock,
   * with it.
   */
  retire(): Promise<void>
}

/**
 * Report "lost" or "unavailable" from the page as Worker loss, and settle retirement on the page's
 * "retired" proof or "unproven" refusal.
 */
export function pageOpfsControl(
  port: MessagePort,
  onLost: (unavailable: boolean) => void,
  onRetired?: () => void,
): PageOpfsControl {
  const stopped = Promise.withResolvers<void>()
  void stopped.promise.catch(() => {})
  port.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === OpfsMessage.RETIRED) {
      stopped.resolve()
      onRetired?.()
    } else if (event.data === OpfsMessage.UNPROVEN) {
      stopped.reject(unprovenStopError())
    } else {
      onLost(event.data === OpfsMessage.UNAVAILABLE)
    }
  }
  return {
    async retire() {
      try {
        port.postMessage(OpfsMessage.RETIRE)
        await stopped.promise
      } finally {
        port.close()
      }
    },
  }
}
