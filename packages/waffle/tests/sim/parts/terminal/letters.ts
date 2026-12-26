/** The bytes at the terminal. Each says who wrote it, and what a writer or the typist writes counts on. */
import { LETTERS, type Run } from "../runs.ts"
import { Key, type TerminalPlan, type Typed, type Writer } from "./plan.ts"

export const MOST_WRITERS = 3
/** In a `Run`: who types. */
const TYPIST = MOST_WRITERS
/** In a `Run`: nobody. Each such byte is a run of its own, and `first` is the byte. */
export const NOBODYS = MOST_WRITERS + 1
export const NEW_LINE = 0x0a
const RETURN = 0x0d

/** A key that ends programs shows as `^C`, so no writer has these two. */
const [FIRST_LETTER, LAST_LETTER, SIGNS] = [0x20, 0x7e, "^C"] as const
const PRINTED = Array.from(
  { length: LAST_LETTER - FIRST_LETTER + 1 },
  (_, i) => FIRST_LETTER + i,
).filter((byte) => !SIGNS.includes(String.fromCharCode(byte)))
/** Typed ones have the top bit. */
const TYPED = 0x80
export const isTypedLetter = (byte: number): boolean => byte >= TYPED

const letterOf = (writer: number, count: number): number =>
  PRINTED[writer * LETTERS + (count % LETTERS)]!
const typedOf = (count: number): number => TYPED + (count % LETTERS)
const lettersOf = (writer: number): readonly number[] =>
  Array.from({ length: LETTERS }, (_, i) => (writer === TYPIST ? typedOf(i) : letterOf(writer, i)))

const NONE = -1
const BYTES = 256
const RUN_OF: Run[] = Array.from({ length: BYTES }, (_, byte) => ({
  writer: NOBODYS,
  first: byte,
  length: 1,
}))
/** The byte that counts on after each one. */
const NEXT = new Int32Array(BYTES).fill(NONE)
for (let writer = 0; writer <= TYPIST; writer++)
  for (const [first, byte] of lettersOf(writer).entries()) {
    RUN_OF[byte] = { writer, first, length: 1 }
    NEXT[byte] = lettersOf(writer)[(first + 1) % LETTERS]!
  }

export function runsIn(bytes: Uint8Array): readonly Run[] {
  const runs: Run[] = []
  for (let from = 0, at = 1; at <= bytes.length; at++) {
    if (bytes[at] === NEXT[bytes[at - 1]!]) continue
    runs.push({ ...RUN_OF[bytes[from]!]!, length: at - from })
    from = at
  }
  return runs
}

const sum = (numbers: readonly number[]): number => numbers.reduce((all, one) => all + one, 0)
/** What a writer hands over, call by call. */
export function callsOf({ calls }: Writer, writer: number): readonly Uint8Array[] {
  return calls.map((size, call) => {
    const before = sum(calls.slice(0, call))
    return Uint8Array.from({ length: size + 1 }, (_, i) =>
      i < size ? letterOf(writer, before + i) : NEW_LINE,
    )
  })
}
/** What is typed, one after the other. */
export function keysOf({ types }: Pick<TerminalPlan, "types">): readonly Uint8Array[] {
  let count = 0
  return types.map(({ key, letters, isOpen, last = [] }: Typed) => {
    const keys = key === undefined ? [] : [key]
    if (key !== undefined && letters === 0) return Uint8Array.from(keys.concat(last))
    const from = count
    count += letters
    const line = Array.from({ length: letters + Number(!isOpen) }, (_, i) =>
      i < letters ? typedOf(from + i) : NEW_LINE,
    )
    return Uint8Array.from(keys.concat(line, last))
  })
}
export const lettersTyped = ({ types }: TerminalPlan): number =>
  sum(types.map(({ letters }) => letters))

const CARET = new TextEncoder().encode(SIGNS)
/** How a byte shows on the terminal. A new line also goes back to the first column. */
export function shownAs(byte: number): readonly number[] {
  if (byte === NEW_LINE) return [RETURN, NEW_LINE]
  return byte === (Key.INTERRUPT as number) ? Array.from(CARET) : [byte]
}
/** Bytes that stood behind these ones before they were shown. */
export const bytesIn = (runs: readonly Run[]): number =>
  sum(
    runs
      .filter(({ writer, first }) => writer !== NOBODYS || first !== RETURN)
      .map(({ length }) => length),
  )
