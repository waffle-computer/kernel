import { ProcessErrno, ProcessError } from "./errors.ts"
import {
  isInstance,
  atomicsCompareExchange,
  atomicsLoad,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  bigIntAsIntN,
  NumberConstructor,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts"

export function packedControl(id: number, value: number): bigint {
  return (BigIntConstructor(id) << 32n) | BigIntConstructor(value >>> 0)
}
export interface CellValidity {
  buffer: SharedArrayBuffer
  byteOffset: number
  id: number
}
/** Captures an incarnation once. Every mutation compares the complete tagged word; a
 * suspended writer can never adopt the identity of a replacement row. Identity
 * metadata stays fixed for this wrapper; revival constructs a new wrapper, while
 * retirement and slot reuse change the shared words. */
export class TaggedCells {
  readonly cells: BigInt64Array
  readonly id: number
  readonly validity?: CellValidity
  private readonly identity?: BigInt64Array
  private readonly expectedIdentity?: bigint
  private readonly idBits: bigint
  private readonly prefix: bigint
  constructor(cells: BigInt64Array, id: number, validity?: CellValidity) {
    this.cells = cells
    this.id = id
    this.idBits = BigIntConstructor(id)
    this.prefix = this.idBits << 32n
    this.validity = validity
    if (validity) {
      this.identity = new BigInt64ArrayConstructor(validity.buffer, validity.byteOffset, 1)
      this.expectedIdentity = packedControl(validity.id, 1)
    }
  }
  get buffer(): SharedArrayBuffer {
    return typedArrayBuffer(this.cells) as SharedArrayBuffer
  }
  get byteOffset(): number {
    return typedArrayByteOffset(this.cells)
  }
  get length(): number {
    return typedArrayLength(this.cells)
  }
  valid(): boolean {
    return this.identity === undefined || atomicsLoad(this.identity, 0) === this.expectedIdentity
  }
  check(): void {
    if (!this.valid())
      throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
  }
  private checked(value: bigint): number {
    this.check()
    if (value >> 32n !== this.idBits)
      throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
    return NumberConstructor(bigIntAsIntN(32, value))
  }
  load(index = 0): number {
    this.check()
    return this.checked(atomicsLoad(this.cells, index))
  }
  /** The whole tagged word, unchecked, for scans that confirm any hit through load(). */
  peek(index: number): bigint {
    return atomicsLoad(this.cells, index)
  }
  compareExchange(index: number, expected: number, replacement: number): number {
    this.check()
    return this.checked(
      atomicsCompareExchange(
        this.cells,
        index,
        this.prefix | BigIntConstructor(expected >>> 0),
        this.prefix | BigIntConstructor(replacement >>> 0),
      ),
    )
  }
  /** Linearizing tagged CAS: if `atomicsCompareExchange` matches `this.prefix | expected`, the
   * write committed onto this exact incarnation even if the row is collected immediately after. */
  compareExchangeCommitted(index: number, expected: number, replacement: number): boolean {
    this.check()
    const expectedWord = this.prefix | BigIntConstructor(expected >>> 0)
    const observed = atomicsCompareExchange(
      this.cells,
      index,
      expectedWord,
      this.prefix | BigIntConstructor(replacement >>> 0),
    )
    if (observed === expectedWord) return true
    this.checked(observed)
    return false
  }
  store(index: number, value: number): number {
    for (;;) {
      const previous = this.load(index)
      if (this.compareExchange(index, previous, value) === previous) return value
    }
  }
  add(index: number, value: number): number {
    for (;;) {
      const previous = this.load(index)
      if (this.compareExchange(index, previous, previous + value) === previous) return previous
    }
  }
  exchange(index: number, value: number): number {
    for (;;) {
      const previous = this.load(index)
      if (this.compareExchange(index, previous, value) === previous) return previous
    }
  }
}
/** Standalone host words are never recycled. Directory words always use TaggedCells. */
export type ControlCells = Int32Array | TaggedCells
export function controlLoad(word: ControlCells, index = 0): number {
  return isInstance(word, TaggedCells) ? word.load(index) : atomicsLoad(word, index)
}
export function controlCas(
  word: ControlCells,
  index: number,
  expected: number,
  value: number,
): number {
  return isInstance(word, TaggedCells)
    ? word.compareExchange(index, expected, value)
    : atomicsCompareExchange(word, index, expected, value)
}
export function controlCasCommitted(
  word: ControlCells,
  index: number,
  expected: number,
  value: number,
): boolean {
  return isInstance(word, TaggedCells)
    ? word.compareExchangeCommitted(index, expected, value)
    : atomicsCompareExchange(word, index, expected, value) === expected
}
