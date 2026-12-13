import { Errno, VfsErrnoError } from "../errno.js"
import { DEFAULT_TAKEOVER_GRACE_MS } from "../ownership/takeover.js"
import { BLOCK_SIZE } from "../types.js"
import type { ExtentDisk, ExtentWriteBatchItem, SelectVolumeRoot, VolumeHead } from "./disk.js"
import { CorruptDiskError, type BlockAddress } from "./format.js"
import type { OpfsIoRequest, OpfsIoResponse } from "./opfs-io-worker.js"
import { OpfsIoKind } from "./opfs-layout.js"
import { readVolumeHeadInOrder } from "./volume-head.js"
import {
  MIN_RUNTIME_OPFS_HANDLES,
  MAX_RUNTIME_OPFS_HANDLES,
  OPFS_QUEUE_WAIT_MS,
  OpfsMessage,
  type OpfsNotice,
} from "./opfs-messages.js"

export interface OpfsExtentDiskOptions {
  readonly port: MessagePort
  readonly dirName: string
  readonly incarnation: number
  readonly create?: boolean
  readonly readOnly?: boolean
  readonly maxHandles: number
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

  private readonly port: MessagePort
  private readonly incarnation: number
  private closeWatch: ReturnType<typeof setTimeout> | undefined
  private closeId?: number
  private readonly pending = new Map<
    number,
    { resolve: (res: OpfsIoResponse) => void; reject: (err: Error) => void }
  >()
  private nextId = 1
  private closed = false
  private _handlesClosed = false
  private _faulted = false
  /** Terminal I/O-worker loss: every pending and later request rejects with it. */
  private lost: Error | undefined

  private constructor(port: MessagePort, incarnation: number, readOnly: boolean) {
    this.port = port
    this.incarnation = incarnation
    this.readOnly = readOnly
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
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  get faulted(): boolean {
    return this._faulted
  }

  /** True from the moment close() begins, before its request reaches the I/O Worker. */
  get closing(): boolean {
    return this.closed
  }

  /** True once the I/O Worker confirmed close, so it holds no OPFS handle for this volume. */
  get handlesClosed(): boolean {
    return this._handlesClosed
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
    if (
      !Number.isInteger(maxHandles) ||
      maxHandles < MIN_RUNTIME_OPFS_HANDLES ||
      maxHandles > MAX_RUNTIME_OPFS_HANDLES
    ) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid OPFS handle grant")
    }
    const disk = new OpfsExtentDisk(options.port, options.incarnation, readOnly)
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
      await disk.send({
        id: 0,
        incarnation: options.incarnation,
        kind: OpfsIoKind.OPEN,
        dirName: options.dirName,
        create,
        readOnly,
        maxHandles,
      })
      return disk
    } finally {
      options.signal?.removeEventListener("abort", onAbort)
    }
  }

  async provisionExtent(extent: number): Promise<void> {
    this.assertWritable()
    await this.send({ id: 0, incarnation: this.incarnation, kind: OpfsIoKind.PROVISION, extent })
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    this.assertOpen()
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Read buffer must be 4 KiB")
    }
    const res = await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: OpfsIoKind.READ,
      extent: address.extent,
      block: address.block,
    })
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS block read")
    }
    into.set(new Uint8Array(res.bytes), 0)
  }

  async readBatch(addresses: readonly BlockAddress[]): Promise<readonly Uint8Array[]> {
    this.assertOpen()
    if (addresses.length === 0) return []
    const res = await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: OpfsIoKind.READ_BATCH,
      addresses: addresses.map((a) => ({ extent: a.extent, block: a.block })),
    })
    const expectedBytes = addresses.length * BLOCK_SIZE
    if (!res.bytes || res.bytes.byteLength !== expectedBytes) {
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS batch block read")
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
      id: 0,
      incarnation: this.incarnation,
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
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS read-ahead")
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
    this.assertWritable()
    if (items.length === 0) return
    const sorted = items.toSorted(
      (a, b) => a.address.extent - b.address.extent || a.address.block - b.address.block,
    )
    const runs = coalesceWriteRuns(sorted)
    const transfer = runs.map((r) => r.bytes)
    await this.send(
      { id: 0, incarnation: this.incarnation, kind: OpfsIoKind.WRITE_RUNS, runs },
      transfer,
    )
  }

  /**
   * OPFS fences at open: the I/O Worker holds the volume's exclusive `meta` sync access handle,
   * so no earlier owner can still publish a root.
   */
  async claimOwnership(): Promise<void> {}

  readVolumeHead(selectRoot: SelectVolumeRoot): Promise<VolumeHead> {
    return readVolumeHeadInOrder(this, selectRoot)
  }

  async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    this.assertOpen()
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Meta buffer must be 4 KiB")
    }
    const res = await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: OpfsIoKind.READ_META,
      slot,
    })
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS meta read")
    }
    into.set(new Uint8Array(res.bytes), 0)
  }

  async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    this.assertWritable()
    const slotCopy = new Uint8Array(bytes)
    const wireBatch = (finalBatch ?? []).map((item) => {
      const copy = new Uint8Array(item.bytes)
      return { extent: item.address.extent, block: item.address.block, bytes: copy.buffer }
    })
    const transfer: Transferable[] = [slotCopy.buffer].concat(wireBatch.map((i) => i.bytes))
    await this.send(
      {
        id: 0,
        incarnation: this.incarnation,
        kind: OpfsIoKind.PUBLISH_ROOT,
        expectedSequence: expectedSequence.toString(),
        slot,
        bytes: slotCopy.buffer,
        finalBatch: wireBatch,
      },
      transfer,
    )
  }

  async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritable()
    await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: OpfsIoKind.TRUNCATE_EXTENT,
      extent,
      blockCount,
    })
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.assertWritable()
    await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: OpfsIoKind.RECLAIM_EXTENT,
      extent,
    })
  }

  private notice(msg: OpfsNotice): void {
    if (msg.type === OpfsMessage.FAULTED) {
      this._faulted = true
      // Let the page finish the failed grant only after the driver can see the fault.
      this.port.postMessage({ type: OpfsMessage.FAULT_OBSERVED })
      return
    }
    if (msg.id === this.closeId) this.watchClose(DEFAULT_TAKEOVER_GRACE_MS)
  }

  private watchClose(delay: number): void {
    clearTimeout(this.closeWatch)
    this.closeWatch = setTimeout(
      () => this.fail(new VfsErrnoError(Errno.EIO, "OPFS I/O worker close timed out")),
      delay,
    )
  }

  /** Only a successful final reply proves every handle closed. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.closeId = this.nextId
    this.watchClose(OPFS_QUEUE_WAIT_MS)
    try {
      await this.send({ id: 0, incarnation: this.incarnation, kind: OpfsIoKind.CLOSE })
      this._handlesClosed = true
    } finally {
      clearTimeout(this.closeWatch)
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        entry.reject(new VfsErrnoError(Errno.EIO, "OPFS disk closed"))
      }
      this.port.close()
    }
  }

  private assertOpen(): void {
    if (this.lost) throw this.lost
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "OPFS disk is closed")
  }

  private assertWritable(): void {
    this.assertOpen()
    if (this._faulted) {
      throw new VfsErrnoError(Errno.EIO, "OPFS volume faulted after flush failure; reopen required")
    }
    if (this.readOnly) throw new VfsErrnoError(Errno.EROFS, "OPFS disk is read-only")
  }

  private async send(
    req: OpfsIoRequest,
    transfer: Transferable[] = [],
  ): Promise<Extract<OpfsIoResponse, { ok: true }>> {
    if (this.lost) throw this.lost
    const id = this.nextId++
    const payload = { ...req, id } as OpfsIoRequest
    const response = await new Promise<OpfsIoResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.port.postMessage(payload, transfer)
    })
    if (!response.ok) {
      if (response.fatalFault) this._faulted = true
      if (response.code === "EBUSY") throw new VfsErrnoError(Errno.EBUSY, response.message)
      if (response.code === "ESTALE") throw new VfsErrnoError(Errno.ESTALE, response.message)
      if (response.code === "ENOSPC") throw new VfsErrnoError(Errno.ENOSPC, response.message)
      throw new VfsErrnoError(Errno.EIO, response.message)
    }
    return response
  }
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
