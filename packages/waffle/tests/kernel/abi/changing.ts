/**
 * The memory of a program whose second thread is always as fast as it can be: whatever a call reads may change as soon as it
 * has been read. Where the rules in `Guest` hold, no call reads a byte twice, and each does what it would have done alone.
 */
import { Guest, type SharedSize } from "../../../kernel/abi/wire.ts"

const FLIPPED = 0xff
type Note = (at: number, length: number) => void
/** What the second thread does when a call has read `length` bytes at `at`. */
export type Change = (own: Uint8Array, at: number, length: number) => void
export const flip: Change = (own, at, length) => {
  for (let i = at; i < at + length; i++) own[i]! ^= FLIPPED
}

/** Says what is read. Writing says nothing. */
class NotedView extends DataView<ArrayBufferLike> {
  constructor(
    buffer: ArrayBufferLike,
    private readonly note: Note,
  ) {
    super(buffer)
  }
  private noted<T>(at: number, length: number, value: T): T {
    this.note(at, length)
    return value
  }
  override getUint8(at: number): number {
    return this.noted(at, 1, super.getUint8(at))
  }
  override getUint16(at: number, isLittle?: boolean): number {
    return this.noted(at, 2, super.getUint16(at, isLittle))
  }
  override getInt32(at: number, isLittle?: boolean): number {
    return this.noted(at, 4, super.getInt32(at, isLittle))
  }
  override getUint32(at: number, isLittle?: boolean): number {
    return this.noted(at, 4, super.getUint32(at, isLittle))
  }
  override getBigInt64(at: number, isLittle?: boolean): bigint {
    return this.noted(at, 8, super.getBigInt64(at, isLittle))
  }
  override getBigUint64(at: number, isLittle?: boolean): bigint {
    return this.noted(at, 8, super.getBigUint64(at, isLittle))
  }
}
/** These only write. */
const WRITERS: ReadonlySet<unknown> = new Set(["set", "fill"])
/** The same for bytes. A part of them, which a call hands on, says it too. */
function noted(bytes: Uint8Array, note: Note): Uint8Array {
  const one = (at: number): number | undefined => {
    const value = bytes[at]
    if (value !== undefined) note(bytes.byteOffset + at, 1)
    return value
  }
  const readers: Readonly<Record<string | symbol, unknown>> = {
    subarray: (from: number, to?: number) => noted(bytes.subarray(from, to), note),
    slice(from: number, to?: number) {
      const part = bytes.subarray(from, to)
      const copy = Uint8Array.from(part)
      note(part.byteOffset, part.length)
      return copy
    },
    indexOf(value: number, from = 0) {
      const at = bytes.indexOf(value, from)
      note(bytes.byteOffset + from, (at < 0 ? bytes.length : at + 1) - from)
      return at
    },
    *[Symbol.iterator]() {
      for (let at = 0; at < bytes.length; at++) yield one(at)!
    },
  }
  const get = (_: Uint8Array, key: string | symbol): unknown => {
    if (typeof key === "string" && /^\d+$/.test(key)) return one(Number(key))
    if (Object.hasOwn(readers, key)) return readers[key]
    const value: unknown = Reflect.get(bytes, key, bytes)
    if (typeof value !== "function" || key === "constructor") return value
    if (!WRITERS.has(key)) throw new Error(`nobody notes what ${String(key)} reads`)
    return value.bind(bytes)
  }
  return new Proxy(bytes, { get, set: (_, key, value) => Reflect.set(bytes, key, value, bytes) })
}

/** Says which memory a program gets, when others can change it. */
export class ToldGuest extends Guest {
  onShared: ((memory: WebAssembly.Memory) => void) | undefined
  override bind(memory: WebAssembly.Memory, size?: SharedSize): void {
    super.bind(memory, size)
    if (this.isShared) this.onShared?.(memory)
  }
}
export class ChangingGuest extends ToldGuest {
  /** What a call has read more than once since `begin`. */
  readonly twice = new Set<number>()
  private once: Set<number> | undefined
  private notedView: DataView | undefined
  private notedBytes: Uint8Array | undefined

  /** While `change` is undefined the memory stays as it is, and only `twice` tells. */
  constructor(public change: Change | undefined = flip) {
    super()
  }
  /** What the program itself sees and writes. */
  get own(): Uint8Array {
    return super.bytes
  }
  /** Only a memory that others can reach changes. */
  override get bytes(): Uint8Array {
    const bytes = super.bytes
    if (!this.isShared) return bytes
    if (this.notedBytes?.length !== bytes.length || this.notedBytes.buffer !== bytes.buffer)
      this.notedBytes = noted(bytes, this.note)
    return this.notedBytes
  }
  override get view(): DataView {
    const view = super.view
    if (!this.isShared) return view
    if (this.notedView?.byteLength !== view.byteLength || this.notedView.buffer !== view.buffer)
      this.notedView = new NotedView(view.buffer, this.note)
    return this.notedView
  }
  /** How many bytes were read since `begin`. */
  get noticed(): number {
    return this.once?.size ?? 0
  }
  begin(): void {
    this.twice.clear()
    this.once = new Set()
  }
  private readonly note: Note = (from, length) => {
    const { own, once, twice } = this
    for (let at = from; once && at < from + length; at++) {
      if (once.has(at)) twice.add(at)
      once.add(at)
    }
    this.change?.(own, from, length)
  }
}
