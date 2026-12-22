// Turns a program's own memory into one the host gives it, so that a Worker can hand the same memory
// to one program after the other. A build tool would do this. The lab does it when loading.
export interface MemoryLimits {
  readonly initial: number
  readonly maximum: number
}
enum Section {
  Import = 2,
  Memory = 5,
}
const HEADER_BYTES = 8
const KIND_MEMORY = 2
const HAS_MAXIMUM = 1
/** `env` and `memory`, each with its length in front. */
const NAME = new TextEncoder().encode("\u0003env\u0006memory")

class Reader {
  constructor(readonly bytes: Uint8Array, public at: number) {}
  u32(): number {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      const byte = this.bytes[this.at++]!
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
  }
}
function leb(value: number): number[] {
  const bytes: number[] = []
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128)
  bytes.push(value)
  return bytes
}
const concat = (parts: readonly ArrayLike<number>[]): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    joined.set(part, at)
    at += part.length
  }
  return joined
}

export function giveMemory(source: Uint8Array): { bytes: Uint8Array<ArrayBuffer>; limits: MemoryLimits } {
  const reader = new Reader(source, HEADER_BYTES)
  const sections: { id: number; start: number; from: number; to: number }[] = []
  while (reader.at < source.length) {
    const start = reader.at
    const id = source[reader.at++]!
    const size = reader.u32()
    sections.push({ id, start, from: reader.at, to: reader.at + size })
    reader.at += size
  }
  const memory = sections.find(({ id }) => id === Section.Memory)
  const imports = sections.find(({ id }) => id === Section.Import)
  if (!memory || !imports) throw new Error("expected imports and a memory of its own")
  const entry = new Reader(source, memory.from)
  if (entry.u32() !== 1) throw new Error("expected one memory")
  const type = source.subarray(entry.at, memory.to)
  if (entry.u32() !== HAS_MAXIMUM) throw new Error("expected a plain memory with a maximum")
  const limits = { initial: entry.u32(), maximum: entry.u32() }
  const list = new Reader(source, imports.from)
  const count = leb(list.u32() + 1)
  const body = concat([count, source.subarray(list.at, imports.to), NAME, [KIND_MEMORY], type])
  const parts: ArrayLike<number>[] = [source.subarray(0, HEADER_BYTES)]
  for (const section of sections) {
    if (section.id === Section.Memory) continue
    if (section.id !== Section.Import) parts.push(source.subarray(section.start, section.to))
    else parts.push([Section.Import], leb(body.length), body)
  }
  return { bytes: concat(parts), limits }
}
