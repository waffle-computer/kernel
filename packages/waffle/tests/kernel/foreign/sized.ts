/** A program from outside of any size, made of many functions like those of a compiler. It ends at once. */
import { Section, sections, u32 } from "../../../kernel/worker/wasm-code.ts"
import { large } from "../worker/hog-programs.ts"

const PART = 1 << 18
const HEADER_BYTES = 8

/** About `bytes` long. Each call with another `mark` makes a program that nobody has seen before. */
export function sized(bytes: number, mark: number): Uint8Array<ArrayBuffer> {
  const part = large(PART)
  const code = sections(part).find(({ id }) => id === Section.CODE)!
  const functions = sections(part).find(({ id }) => id === Section.FUNCTION)!
  const times = Math.max(1, Math.round(bytes / (code.end - code.from)))
  const [types, bodies] = [functions, code].map(({ from, end }) => part.subarray(from, end)) as [
    Uint8Array,
    Uint8Array,
  ]
  const count = countOf(types)
  /** The list of a section, so many times after each other, with one count before them. */
  const repeated = (id: Section, list: Uint8Array): Uint8Array[] => {
    const entries = list.subarray(u32(count).length)
    const all = new Uint8Array(u32(count * times))
    const length = all.length + entries.length * times
    const lead: Uint8Array[] = [new Uint8Array([id].concat(u32(length))), all]
    return lead.concat(Array.from({ length: times }, () => entries))
  }
  const custom = new Uint8Array([Section.CUSTOM, 6, 1, 0x6d].concat(Array.from(wordOf(mark))))
  const others = sections(part).flatMap((section): Uint8Array[] => {
    if (section.id === Section.FUNCTION) return repeated(Section.FUNCTION, types)
    if (section.id === Section.CODE) return repeated(Section.CODE, bodies)
    const { id, from, end } = section
    return [new Uint8Array([id].concat(u32(end - from))), part.subarray(from, end)]
  })
  const header: Uint8Array[] = [part.subarray(0, HEADER_BYTES)]
  const chunks = header.concat(others, custom)
  return new Uint8Array(Buffer.concat(chunks))
}
function countOf(list: Uint8Array): number {
  let value = 0
  for (const [at, byte] of list.entries()) {
    value |= (byte & 0x7f) << (at * 7)
    if (byte < 0x80) return value
  }
  return value
}
const wordOf = (value: number): Uint8Array => new Uint8Array(Uint32Array.of(value).buffer)
