import {
  isSharedArrayBuffer,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  BigIntConstructor,
  NumberConstructor,
  numberIsInteger,
  mathFloor,
  mathMin,
  mathMax,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsOr,
  atomicsStore,
  pipePause,
  sharedArrayBufferByteLength,
  sharedArrayBufferGrow,
  sharedArrayBufferMaxByteLength,
  typedArrayBuffer,
  typedArrayLength,
  rethrowStackExhaustion,
} from "../intrinsics.ts"
import { allocateSharedControl } from "../../memory/allocator.js"
import { ProcessError } from "../types.js"
import { requireBootstrapClaim, type BootstrapClaimed } from "../../core/control/bootstrap-claim.ts"
import { allocatePipeBuffer, defaultPipeWake, notify, PipeErrno, validLimit } from "./control.js"
import { ALLOCATED, HIGH, LOW, STOP, high, low, pack, splitWord, stopped } from "./cursor-word.js"

export interface PipePublicationRegistryHandle extends BootstrapClaimed {
  buffer: SharedArrayBuffer
  processCapacity: number
  /** Initial allocation hint, not a per-process lifetime limit. */
  cellsPerProcess: number
  wake: Int32Array
}

const OWNER_REVOKED = 1n << 31n
const OWNER_REVOKED_LOW = 0x8000_0000
/** Owner-table word of a slot no process occupies. */
const NO_OWNER = 0n
const NO_OWNER_SLOT = -1
function registryPid(value: bigint): number {
  return NumberConstructor(value >> 32n)
}
function registryOwner(pid: number): bigint {
  return BigIntConstructor(pid) << 32n
}
// A cell's epoch word holds its reuse tag (bits 16 to 30) and its hold count (bits 0 to 15).
// A cell reference is (tag << 16) | index, so a reference names one incarnation of a cell.
export const CELL_INDEX = 0xffff
const CELL_HOLDS = 0xffff
export const CELL_TAG_SHIFT = 16
const LAST_CELL_TAG = 0x7ffe
const MAX_CELLS = 1 << 16
// Each 16-byte cell holds two 64-bit words: [epoch|owner] at +0 and [cursor] at +1.
export const CURSOR_STRIDE = 2
export const CURSOR_OFFSET = 1
// Fixed standalone arenas have no owner table. Their pipe invalidates slots locally.
const LOCAL = 0
const PIPE_OWNER = -1
const RENEWAL_RESERVE = 194
const FREE_OFFSET = BigInt64ArrayConstructor.BYTES_PER_ELEMENT
const CHARGED_OFFSET = FREE_OFFSET + BigInt64ArrayConstructor.BYTES_PER_ELEMENT
export const OWNERS_OFFSET = CHARGED_OFFSET + BigInt64ArrayConstructor.BYTES_PER_ELEMENT
/** A cell in int32 words: the word indexes within it, then its length. An `enum`, so bundlers
 * inline the members into the ring's read and write paths. */
export enum CellWord {
  Epoch = 0,
  /** The owner word of a free cell links to the next free one. */
  Owner = 1,
  /** First of the two words holding the 64-bit cursor. */
  Cursor = 2,
  Stride = 4,
}
const CELL_BYTES = CellWord.Stride * Int32ArrayConstructor.BYTES_PER_ELEMENT
/** One publication and consumption per writer, one marker per reader, plus room
 * for replacing slots and renewing stopped cursors. No growth or process directory. */
export function localPipeRegistry(
  writers: number,
  readers: number,
  wake: Int32Array,
  allocate: (length: number) => SharedArrayBuffer = (length) => allocateSharedControl(length),
): PipePublicationRegistryHandle {
  const cells = mathMin(MAX_CELLS, 2 * (2 * writers + readers + 1))
  return {
    buffer: allocate(OWNERS_OFFSET + cells * CELL_BYTES),
    processCapacity: LOCAL,
    cellsPerProcess: cells,
    wake,
  }
}

/** Host-only service capability: never expose this control buffer as guest WASM memory.
 * Authorization (parent chain/job ownership) belongs to the process service, BEFORE revoke.
 * The service enrolls each newly issued, never-reused PID before exporting any endpoints.
 * Collection freezes its cursors and releases its bounded owner row. PID and revoked flag
 * share one CAS word: a paused allocator or killer cannot change a reused row.
 * Only enrollment creates owners; delayed allocate/revoke/collect calls never recreate one.
 *
 * Cells are reference counted and reused. Each 16-byte cell holds an epoch word (reuse tag
 * and hold count), its owner PID and the 64-bit cursor. A ring mapping the cell is one hold;
 * every operation that mutates the cursor (CAS, freeze) holds it too, and every load outside
 * a hold is validated against the tag afterwards. The cell returns to a tagged free stack
 * only when its last hold drops, and its tag advances first, so a retained raw view or a
 * stale reference can never act on another pipe's cursor: either it still holds the old
 * incarnation (which therefore is not reused), or its enter and tag checks fail. A Worker
 * that dies holding a cell quarantines that one cell. A tag that reaches LAST_CELL_TAG
 * retires its cell. Revocation stops the PID's cells and every pipe-owned consumption cursor.
 * Bounds: 1024 simultaneous enrolled processes and 65536 simultaneous cells by default, and
 * at most 65536 cells (the declared maximum is ~1 MiB). Each cell can be reused 32767 times,
 * so a root's lifetime cell capacity is about 2^31. Exhaustion is ENFILE.
 * No guest holds a lock. This requires modern growable SharedArrayBuffer support.
 */
export class PipePublicationRegistry {
  readonly wake: Int32Array
  private readonly owners: BigInt64Array
  private readonly ownerCapacity: number
  private readonly allocated: Int32Array
  private readonly charged: Int32Array
  private readonly admissionLimit: number
  readonly local: boolean
  /** Tagged free-stack head: low word is index + 1 (0 when empty), high word an ABA count. */
  private readonly free: BigInt64Array
  /** The cells this Worker has seen, `CellWord.Stride` words each. `cellWords` extends it. */
  private cells: Int32Array
  /** The same cells as 64-bit words, `CURSOR_STRIDE` each, so cursor ops never allocate views. */
  private cursors: BigInt64Array
  private mappedCells = 0
  private readonly cellBase: number
  private readonly maxCells: number
  private readonly data: PipePublicationRegistryHandle
  constructor(
    options: {
      processCapacity?: number
      cellsPerProcess?: number
      maxCells?: number
      wake?: Int32Array
      /** Host allocator charges the declared backing before constructing it. */
      allocate?: (length: number, maxByteLength: number) => SharedArrayBuffer
    } = {},
    attached?: PipePublicationRegistryHandle,
  ) {
    // A bootstrap's registry handle yields no pipe authority once the broker retired its image.
    requireBootstrapClaim(attached)
    const processCapacity = attached?.processCapacity ?? options.processCapacity ?? 1024
    const cellsPerProcess = attached?.cellsPerProcess ?? options.cellsPerProcess ?? 128
    this.local = attached?.processCapacity === LOCAL
    if ((!this.local && !validLimit(processCapacity)) || !validLimit(cellsPerProcess))
      throw new RangeError("invalid pipe registry capacity")
    this.wake = attached?.wake ?? options.wake ?? defaultPipeWake()
    if (!isSharedArrayBuffer(typedArrayBuffer(this.wake)) || typedArrayLength(this.wake) !== 1)
      throw new TypeError("registry wake must be one shared int32")
    this.cellBase = OWNERS_OFFSET + processCapacity * BigInt64ArrayConstructor.BYTES_PER_ELEMENT
    this.maxCells = attached
      ? (sharedArrayBufferMaxByteLength(attached.buffer) - this.cellBase) / CELL_BYTES
      : (options.maxCells ?? MAX_CELLS)
    if (!numberIsInteger(this.maxCells) || this.maxCells <= 0 || this.maxCells > MAX_CELLS)
      throw new RangeError("invalid pipe registry cell limit")
    const reserve = mathMax(1, mathMin(RENEWAL_RESERVE, mathFloor(this.maxCells / 4)))
    this.admissionLimit = this.maxCells - reserve
    const initialCells = mathMin(processCapacity * cellsPerProcess, this.maxCells)
    const bytes = this.cellBase + initialCells * CELL_BYTES
    const maximum = this.cellBase + this.maxCells * CELL_BYTES
    const buffer =
      attached?.buffer ??
      (options.allocate ? options.allocate(bytes, maximum) : allocatePipeBuffer(bytes, maximum))
    this.data = { buffer, processCapacity, cellsPerProcess, wake: this.wake }
    this.allocated = new Int32ArrayConstructor(buffer, 0, 1)
    this.charged = new Int32ArrayConstructor(buffer, CHARGED_OFFSET, 1)
    this.free = new BigInt64ArrayConstructor(buffer, FREE_OFFSET, 1)
    this.owners = new BigInt64ArrayConstructor(buffer, OWNERS_OFFSET, processCapacity)
    this.ownerCapacity = processCapacity
    this.cells = new Int32ArrayConstructor(buffer, this.cellBase, 0)
    this.cursors = new BigInt64ArrayConstructor(buffer, this.cellBase, 0)
    this.mapCells()
  }
  /** View every cell the buffer backs now. The length is explicit: see docs/shared-memory.md. */
  private mapCells(): Int32Array {
    const { buffer } = this.data
    this.mappedCells = mathFloor((sharedArrayBufferByteLength(buffer) - this.cellBase) / CELL_BYTES)
    this.cells = new Int32ArrayConstructor(
      buffer,
      this.cellBase,
      this.mappedCells * CellWord.Stride,
    )
    this.cursors = new BigInt64ArrayConstructor(
      buffer,
      this.cellBase,
      this.mappedCells * CURSOR_STRIDE,
    )
    return this.cells
  }
  handle(): PipePublicationRegistryHandle {
    return { ...this.data }
  }
  get processCount(): number {
    let count = 0
    for (let slot = 0; slot < typedArrayLength(this.owners); slot++)
      if (atomicsLoad(this.owners, slot)) count++
    return count
  }
  /** Every enrolled PID, revoked or not, for the page's sweep of unpublished enrollments. */
  enrolledPids(): number[] {
    const pids: number[] = []
    for (let slot = 0; slot < typedArrayLength(this.owners); slot++) {
      const pid = registryPid(atomicsLoad(this.owners, slot))
      if (pid > 0) pids.push(pid)
    }
    return pids
  }
  private process(pid: number): { slot: number; value: bigint } | undefined {
    if (!numberIsInteger(pid) || pid <= 0 || pid > 0x7fffffff)
      throw new Error("invalid registry process")
    // Collection leaves holes. An empty earlier probe does not end a lookup.
    for (let probe = 0; probe < typedArrayLength(this.owners); probe++) {
      const slot = (pid + probe) % typedArrayLength(this.owners)
      const value = atomicsLoad(this.owners, slot)
      if (registryPid(value) === pid) return { slot, value }
    }
    return undefined
  }
  /** Creation-only service capability. Register a newly issued PID before publishing it to
   * workers or exporting its descriptors. Repeated registration of a live owner is harmless;
   * callers MUST NOT enroll historical PIDs after collection. Attached workers only use the
   * pre-existing enrollment, so late worker startup cannot resurrect a collected process.
   */
  registerProcess(pid: number): void {
    const existing = this.process(pid)
    if (existing) {
      if (existing.value & OWNER_REVOKED) throw new Error("pipe process is revoked")
      return
    }
    for (let probe = 0; probe < typedArrayLength(this.owners); probe++) {
      const slot = (pid + probe) % typedArrayLength(this.owners)
      const previous = atomicsCompareExchange(this.owners, slot, NO_OWNER, registryOwner(pid))
      if (!previous) return
      if (registryPid(previous) === pid) {
        if (previous & OWNER_REVOKED) throw new Error("pipe process is revoked")
        return
      }
    }
    throw new ProcessError(PipeErrno.NFILE, "pipe process registry is full")
  }
  ownerSlot(pid: number): number {
    if (this.local) return NO_OWNER_SLOT
    if (!numberIsInteger(pid) || pid <= 0 || pid > 0x7fffffff)
      throw new Error("invalid registry process")
    const capacity = this.ownerCapacity
    for (let probe = 0; probe < capacity; probe++) {
      const slot = (pid + probe) % capacity
      if (splitWord(atomicsLoad(this.owners, slot))[HIGH]! === pid) return slot
    }
    return NO_OWNER_SLOT
  }
  isRevoked(pid: number): boolean {
    if (this.local) return false
    if (!numberIsInteger(pid) || pid <= 0 || pid > 0x7fffffff)
      throw new Error("invalid registry process")
    const capacity = this.ownerCapacity
    for (let probe = 0; probe < capacity; probe++) {
      const slot = (pid + probe) % capacity
      const words = splitWord(atomicsLoad(this.owners, slot))
      if (words[HIGH]! === pid) return (words[LOW]! & OWNER_REVOKED_LOW) !== 0
    }
    return true
  }
  isRevokedAt(pid: number, slot: number): boolean {
    if (this.local) return false
    if (slot >= 0) {
      const words = splitWord(atomicsLoad(this.owners, slot))
      if (words[HIGH]! === pid) return (words[LOW]! & OWNER_REVOKED_LOW) !== 0
    }
    return this.isRevoked(pid)
  }
  /** A charge covers an in-flight allocation until recycling finishes, including
   * any time a stopped Worker or scanner holds a displaced cell. Final tags stay charged. */
  private claim(limit: number): number {
    for (;;) {
      const used = atomicsLoad(this.charged, 0)
      if (used >= limit)
        throw new ProcessError(PipeErrno.NFILE, "pipe cursor registry limit reached")
      if (atomicsCompareExchange(this.charged, 0, used, used + 1) === used) break
    }
    pipePause("cell.charged")
    try {
      return this.reserveCell()
    } catch (error) {
      atomicsAdd(this.charged, 0, -1)
      throw error
    }
  }
  /** Pop a released cell, or take a never-used one. Its hold count is zero. */
  private reserveCell(): number {
    for (;;) {
      const head = atomicsLoad(this.free, 0)
      const top = low(head)
      if (!top) break
      // The link lives in the free cell's owner word. A cell popped and reused meanwhile
      // gives a garbage link, but then the head's ABA count has moved and the CAS fails.
      const next = atomicsLoad(
        this.cellWords(top - 1),
        (top - 1) * CellWord.Stride + CellWord.Owner,
      )
      if (atomicsCompareExchange(this.free, 0, head, pack(next, high(head) + 1)) === head)
        return top - 1
    }
    for (;;) {
      const index = atomicsLoad(this.allocated, 0)
      if (index >= this.maxCells)
        throw new ProcessError(PipeErrno.NFILE, "pipe cursor registry limit reached")
      // Back the cell before counting it: revocation scans every counted cell, and an
      // allocator that stops here must not leave a counted cell past the buffer's end.
      this.ensureCell(index)
      if (atomicsCompareExchange(this.allocated, 0, index, index + 1) === index) return index
    }
  }
  /** Return a cell whose last hold dropped. Its tag advances before anyone can reuse it. */
  private releaseCell(index: number, tag: number): void {
    // A cell out of tags stays retired with no holds, so no reference can enter it again.
    if (tag >= LAST_CELL_TAG) return
    atomicsStore(
      this.cellWords(index),
      index * CellWord.Stride + CellWord.Epoch,
      (tag + 1) << CELL_TAG_SHIFT,
    )
    for (;;) {
      const head = atomicsLoad(this.free, 0)
      atomicsStore(this.cellWords(index), index * CellWord.Stride + CellWord.Owner, low(head))
      if (atomicsCompareExchange(this.free, 0, head, pack(index + 1, high(head) + 1)) !== head)
        continue
      pipePause("cell.recycled")
      atomicsAdd(this.charged, 0, -1)
      return
    }
  }
  private ensureCell(index: number): void {
    const buffer = this.data.buffer
    const needed = this.cellBase + (index + 1) * CELL_BYTES
    if (sharedArrayBufferByteLength(buffer) >= needed) return
    const target = mathMin(
      sharedArrayBufferMaxByteLength(buffer),
      mathMax(needed, sharedArrayBufferByteLength(buffer) * 2),
    )
    try {
      sharedArrayBufferGrow(buffer, target)
    } catch (error) {
      rethrowStackExhaustion(error)
      // Another allocator can grow beyond our target between reading length and grow().
      // That operation cannot shrink the buffer, but its RangeError is not an allocation
      // failure if the cell we actually need is already available.
      if (!(error instanceof RangeError) || sharedArrayBufferByteLength(buffer) < needed)
        throw error
    }
  }
  /** Internal cursor allocation. Returns a cell reference holding one hold, which the caller
   * owns: a ring keeps it while its mapping names the cell, then drops it with `leave`. */
  allocate(pid: number): number {
    if (this.local) return this.createCell(pid, this.admissionLimit)
    const owner = this.process(pid)
    if (!owner || owner.value & OWNER_REVOKED) throw new Error("pipe process is revoked")
    const ref = this.createCell(pid, this.admissionLimit)
    // Publish the fixed owner before rechecking enrollment. Revoke marks the row before scanning.
    const value = atomicsLoad(this.owners, owner.slot)
    if (registryPid(value) === pid && !(value & OWNER_REVOKED)) return ref
    atomicsOr(this.cursors, (ref & CELL_INDEX) * CURSOR_STRIDE + CURSOR_OFFSET, STOP)
    this.leave(ref)
    throw new Error("pipe process is revoked")
  }
  allocateConsumption(renewing: boolean): number {
    return this.createCell(PIPE_OWNER, renewing ? this.maxCells : this.admissionLimit)
  }
  private createCell(pid: number, limit: number): number {
    const index = this.claim(limit)
    const cells = this.cellWords(index)
    const base = index * CellWord.Stride
    const tag = atomicsLoad(cells, base + CellWord.Epoch) >>> CELL_TAG_SHIFT
    const ref = (tag << CELL_TAG_SHIFT) | index
    // Nobody can enter a cell with no holds, so these stores precede any other use of it.
    atomicsStore(cells, base + CellWord.Owner, pid)
    atomicsStore(this.cursors, index * CURSOR_STRIDE + CURSOR_OFFSET, ALLOCATED)
    atomicsStore(cells, base + CellWord.Epoch, (tag << CELL_TAG_SHIFT) | 1)
    return ref
  }
  /** Take one hold on this incarnation of a cell. False once it was released. */
  enter(ref: number): boolean {
    const index = ref & CELL_INDEX,
      at = index * CellWord.Stride + CellWord.Epoch,
      tag = ref >>> CELL_TAG_SHIFT
    const cells = this.cellWords(index)
    for (;;) {
      const epoch = atomicsLoad(cells, at)
      const holds = epoch & CELL_HOLDS
      if (epoch >>> CELL_TAG_SHIFT !== tag || !holds) return false
      if (holds === CELL_HOLDS) throw new RangeError("pipe cursor hold limit reached")
      if (atomicsCompareExchange(cells, at, epoch, epoch + 1) === epoch) return true
    }
  }
  /** Drop one hold; the last one returns the cell for reuse. */
  leave(ref: number): void {
    const index = ref & CELL_INDEX
    const previous = atomicsAdd(this.cellWords(index), index * CellWord.Stride + CellWord.Epoch, -1)
    if ((previous & CELL_HOLDS) === 1) this.releaseCell(index, previous >>> CELL_TAG_SHIFT)
  }
  /** Whether this incarnation is still unreleased: validates a cursor loaded without a hold. */
  current(ref: number): boolean {
    const index = ref & CELL_INDEX
    const epoch = atomicsLoad(this.cellWords(index), index * CellWord.Stride + CellWord.Epoch)
    return epoch >>> CELL_TAG_SHIFT === ref >>> CELL_TAG_SHIFT
  }
  /** Epoch and owner words of every cell up to `index` or further; rings validate unheld loads
   * against them. Another Worker may have grown the buffer, so a cell past this view needs a
   * longer one. */
  cellWords(index: number): Int32Array {
    return index < this.mappedCells ? this.cells : this.mapCells()
  }
  /** 64-bit cursor words covering every cell up to `index` or further; paired with `cellWords`. */
  cellCursors(index: number): BigInt64Array {
    if (index >= this.mappedCells) this.mapCells()
    return this.cursors
  }
  /** Raw cursor view of a cell. Callers act on it only while holding the reference. */
  canonical(ref: number): BigInt64Array {
    const index = ref & CELL_INDEX
    const offset =
      this.cellBase + index * CELL_BYTES + CellWord.Cursor * Int32ArrayConstructor.BYTES_PER_ELEMENT
    if (
      !numberIsInteger(ref) ||
      ref < 0 ||
      index >= atomicsLoad(this.allocated, 0) ||
      offset + BigInt64ArrayConstructor.BYTES_PER_ELEMENT >
        sharedArrayBufferByteLength(this.data.buffer)
    )
      throw new RangeError("invalid pipe cursor")
    // Per-cell views remain valid after growth, including in a handle cloned before growth.
    return new BigInt64ArrayConstructor(this.data.buffer, offset, 1)
  }
  get charges(): number {
    return atomicsLoad(this.charged, 0)
  }
  /** Cells currently held, for diagnostics and tests. */
  get cellsInUse(): number {
    let count = 0
    const limit = atomicsLoad(this.allocated, 0)
    for (let index = 0; index < limit; index++)
      if (atomicsLoad(this.cellWords(index), index * CellWord.Stride + CellWord.Epoch) & CELL_HOLDS)
        count++
    return count
  }
  /** Mark the owner revoked. The caller then freezes its cells: the scan follows the CAS. */
  private markRevoked(pid: number): { slot: number; value: bigint } | undefined {
    const owner = this.process(pid)
    if (!owner) return undefined
    for (;;) {
      const value = atomicsLoad(this.owners, owner.slot)
      if (registryPid(value) !== pid) return undefined
      const revoked = value | OWNER_REVOKED
      if (atomicsCompareExchange(this.owners, owner.slot, value, revoked) === value)
        return { slot: owner.slot, value: revoked }
    }
  }
  /** Stop even a read prepared against a closed writer or an already reused reader slot. A hold pins the owner word while it is checked.
   * A cell at its hold limit cannot be held; the scan still freezes every other cell, then
   * reports that one. */
  private freezeCells(pid: number): void {
    const limit = atomicsLoad(this.allocated, 0)
    if (limit > this.mappedCells) this.mapCells()
    const cells = this.cells
    const cursors = this.cursors
    let failure: unknown
    for (let index = 0; index < limit; index++) {
      if (!this.freezeCell(index, pid, cells, cursors))
        failure ??= new RangeError("pipe cursor hold limit reached")
    }
    if (failure !== undefined) throw failure
  }
  /** Freeze cell `index` if owned by `pid` or pipe-owned. Returns `false` only on hold overflow. */
  private freezeCell(
    index: number,
    pid: number,
    cells: Int32Array,
    cursors: BigInt64Array,
  ): boolean {
    const epochAt = index * CellWord.Stride + CellWord.Epoch
    const ownerAt = index * CellWord.Stride + CellWord.Owner
    const cursorAt = index * CURSOR_STRIDE + CURSOR_OFFSET
    const epoch = atomicsLoad(cells, epochAt)
    const holds = epoch & CELL_HOLDS
    if (!holds) return true
    const owner = atomicsLoad(cells, ownerAt)
    if (owner !== pid && owner !== PIPE_OWNER) return true
    // STOP is monotonic for one (index, tag) incarnation: skip hold + OR if already stopped.
    const tag = epoch >>> CELL_TAG_SHIFT
    if (
      stopped(atomicsLoad(cursors, cursorAt)) &&
      atomicsLoad(cells, epochAt) >>> CELL_TAG_SHIFT === tag
    )
      return true
    if (holds === CELL_HOLDS) return false
    const ref = (epoch & ~CELL_HOLDS) | index
    const heldDirectly = atomicsCompareExchange(cells, epochAt, epoch, epoch + 1) === epoch
    if (!heldDirectly && !this.tryEnter(ref)) return this.cellNotSaturated(cells, epochAt, tag)
    const heldOwner = atomicsLoad(cells, ownerAt)
    if (heldOwner === pid || heldOwner === PIPE_OWNER) atomicsOr(cursors, cursorAt, STOP)
    const previous = atomicsAdd(cells, epochAt, -1)
    if ((previous & CELL_HOLDS) === 1) this.releaseCell(index, previous >>> CELL_TAG_SHIFT)
    return true
  }
  private tryEnter(ref: number): boolean {
    try {
      return this.enter(ref)
    } catch (error) {
      rethrowStackExhaustion(error)
      return false
    }
  }
  private cellNotSaturated(cells: Int32Array, epochAt: number, tag: number): boolean {
    const epoch = atomicsLoad(cells, epochAt)
    return epoch >>> CELL_TAG_SHIFT !== tag || (epoch & CELL_HOLDS) !== CELL_HOLDS
  }
  revoke(pid: number): void {
    const owner = this.markRevoked(pid)
    if (!owner) return
    try {
      this.freezeCells(pid)
    } finally {
      notify(this.wake)
    }
  }
  /** Host resource-fence completion: freeze even unannounced descendant-created pipes and
   * release this owner's row. Physical worker termination is not required. Cells stay with
   * the rings that map them: a reader may still drain a collected writer's committed bytes.
   */
  collectProcess(pid: number): void {
    const owner = this.markRevoked(pid)
    if (!owner) return
    try {
      this.freezeCells(pid)
    } finally {
      atomicsCompareExchange(this.owners, owner.slot, owner.value, NO_OWNER)
      notify(this.wake)
    }
  }
}
export function attachPipePublicationRegistry(
  handle: PipePublicationRegistryHandle,
): PipePublicationRegistry {
  return new PipePublicationRegistry({}, handle)
}
