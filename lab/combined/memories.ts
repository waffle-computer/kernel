/** Lend memories to programs, so that a shell loop does not leave one behind per command. From `lab/home`. */
import { PAGE } from "./program.ts"

const IMPORT = 2
const MEMORY = 5
const HEADER = 8
/** Where a rewritten program finds its memory. */
export const MEMORY_MODULE = "lab"
export const MEMORY_NAME = "memory"
const EXTERNAL_MEMORY = 2
const HAS_MAXIMUM = 1
/** How far a memory may have grown and still be lent again, unless the kernel is told otherwise. */
const SPARE_PAGES = 32
/** What a Worker keeps for the next programs: a few small memories and one or two of a shell. */
const KEPT_PAGES = 200

export interface MemoryShape {
  readonly initial: number
  readonly maximum: number | undefined
}

function readU32(bytes: Uint8Array, at: number): [value: number, next: number] {
  let value = 0
  let shift = 0
  for (;;) {
    const byte = bytes[at++]!
    value += (byte & 0x7f) * 2 ** shift
    if (!(byte & 0x80)) return [value, at]
    shift += 7
  }
}
function u32(value: number): number[] {
  const bytes: number[] = []
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  bytes.push(value)
  return bytes
}
const name = (text: string): number[] => [text.length].concat(Array.from(text, (c) => c.charCodeAt(0)))

/** Turn the one memory a program defines into an import. No index changes, so the rest stays as it is. */
export function importMemory(source: Uint8Array): { bytes: Uint8Array<ArrayBuffer>; shape: MemoryShape } | undefined {
  const parts: Uint8Array[] = [source.subarray(0, HEADER)]
  let limits: Uint8Array | undefined
  let shape: MemoryShape | undefined
  let importAt = -1
  for (let at = HEADER; at < source.length; ) {
    const id = source[at]!
    const [size, body] = readU32(source, at + 1)
    const end = body + size
    if (id === IMPORT) importAt = parts.length
    if (id === MEMORY) {
      const [, first] = readU32(source, body)
      const [initial, next] = readU32(source, first + 1)
      const maximum = source[first]! & HAS_MAXIMUM ? readU32(source, next)[0] : undefined
      shape = { initial, maximum }
      limits = source.subarray(first, end)
    } else parts.push(source.subarray(at, end))
    at = end
  }
  if (!limits || !shape || importAt < 0) return undefined
  const old = parts[importAt]!
  const [, body] = readU32(old, 1)
  const [count, entries] = readU32(old, body)
  const extra = name(MEMORY_MODULE).concat(name(MEMORY_NAME), EXTERNAL_MEMORY, Array.from(limits))
  const head = u32(count + 1)
  const size = head.length + (old.length - entries) + extra.length
  parts.splice(importAt, 1, new Uint8Array([IMPORT].concat(u32(size), head)), old.subarray(entries), new Uint8Array(extra))
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return { bytes, shape }
}

export class MemoryPool {
  private readonly spare = new Map<string, WebAssembly.Memory[]>()
  private keptPages = 0
  /** Memories let go since the last collection that this Worker asked for. */
  private dead = 0
  made = 0
  lent = 0
  clearedBytes = 0
  constructor(private readonly sparePages = SPARE_PAGES) {}
  private listOf({ initial, maximum }: MemoryShape): WebAssembly.Memory[] {
    const key = `${initial}:${maximum}`
    let list = this.spare.get(key)
    if (!list) this.spare.set(key, (list = []))
    return list
  }
  /** Throws a `RangeError` when the engine has no room. */
  take(shape: MemoryShape): WebAssembly.Memory {
    const memory = this.listOf(shape).pop()
    if (memory) {
      this.lent++
      this.keptPages -= memory.buffer.byteLength / PAGE
      return memory
    }
    const made = new WebAssembly.Memory(shape.maximum === undefined ? { initial: shape.initial } : { initial: shape.initial, maximum: shape.maximum })
    this.made++
    return made
  }
  /**
   * Memory cannot shrink, and a program that grew it does so again next time. One that has grown a
   * little is lent again as it is, and one that has grown a lot goes to the garbage collector.
   */
  give(memory: WebAssembly.Memory, shape: MemoryShape): void {
    const { buffer } = memory
    const pages = buffer.byteLength / PAGE
    if (pages > shape.initial + this.sparePages || this.keptPages + pages > KEPT_PAGES) {
      this.dead++
      return
    }
    new Uint8Array(buffer).fill(0)
    this.clearedBytes += buffer.byteLength
    this.keptPages += pages
    this.listOf(shape).push(memory)
  }
  /** Another Worker cannot get a memory. No engine has a call to collect, but V8 does it when a new one is asked for in vain. */
  makeRoom(): void {
    for (const list of this.spare.values()) this.dead += list.splice(0).length
    this.keptPages = 0
    if (this.dead === 0) return
    this.dead = 0
    try {
      new WebAssembly.Memory({ initial: 1, maximum: 1 })
      this.dead = 1
    } catch {
      // Collected, and still no room.
    }
  }
}
