/** How the parts of a row are told: each field by its name, and most of them only when they say something. */
import { CONTINUED, SENT, startErrnoOf, STOPPED } from "../../../../kernel/abi/child-status.ts"
import { MOST_PROCS, Signal } from "../../../../kernel/tables/layout.ts"

/** Signals 1 to 31, in their order. The kernel has names only for those that it treats in a way of its own. */
const SIGNALS =
  "HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO PWR SYS".split(
    " ",
  )

/** Tells a word, or `undefined` when there is nothing to tell. */
export type Tell = (value: number, at: number) => string | undefined
type Numbers = Readonly<Record<string, number | string>>
/** The names of an enum of field numbers. */
type FieldOf<E> = Extract<keyof E, string>

export const plain: Tell = (value) => (value === 0 ? undefined : String(value))
export const octal: Tell = (value) => (value === 0 ? undefined : `0${value.toString(8)}`)
/** Of a word that is 0 or 1. */
export const isSaid: Tell = (value) => (value === 1 ? "" : plain(value, 0))
/** By the names of an enum. The one for 0 isn't worth a word. */
export const named =
  (names: Numbers): Tell =>
  (value) =>
    value === 0 ? undefined : String(names[value] ?? value).toLowerCase()
/** Which signals a mask has. */
export function signalsIn(mask: number): string {
  const all = SIGNALS.map((_, i) => i + 1).concat(Signal.CANCEL)
  const some = all.filter((signal) => (mask & (1 << signal)) !== 0)
  if (some.length > all.length / 2) {
    const others = all.filter((signal) => !some.includes(signal)).map(signalName)
    return `all but ${others.join(" ") || "none"}`
  }
  return some.map(signalName).join(" ")
}
export const signalName = (signal: number): string =>
  signal === Signal.CANCEL ? "CANCEL" : (SIGNALS[signal - 1] ?? String(signal))
export const mask: Tell = (value) => (value === 0 ? undefined : signalsIn(value))
/** How somebody ended, as `wait` tells it. */
export function ending(status: number, nameOf = signalName): string {
  const signal = status & STOPPED
  if (status < 0) return "by itself"
  if (signal !== 0) return `signal ${nameOf(signal)}`
  const errno = startErrnoOf(status)
  return `status ${(status >>> 8) & 0xff}${errno === 0 ? "" : `, because it could not begin (${errno})`}`
}
/** What a process has last heard of a child. */
export function newsOf(status: number): string {
  if (status === CONTINUED) return "goes on"
  if (status === SENT) return "has sent the signal"
  if ((status & STOPPED) === STOPPED) return `was stopped by ${signalName(status >>> 8)}`
  return `with ${ending(status)}`
}

/** What is said about the fields of a table. */
export interface Fields {
  readonly told: readonly { readonly name: string; readonly field: number; readonly tell: Tell }[]
}
/**
 * All fields of `fields` are told as numbers, but those that `told` has words for and those in `notHere`. Those are told in another
 * way, such as a list by the names of who is on it, or not at all. `../digests.ts` has every word.
 */
export function fieldsOf<E extends Numbers>(
  fields: E,
  told: Readonly<Partial<Record<FieldOf<E>, Tell>>>,
  notHere: readonly FieldOf<E>[],
): Fields {
  const names = Object.keys(fields).filter((name) => Number.isNaN(Number(name)) && name !== "WORDS")
  return {
    told: names
      .filter((name) => !(notHere as readonly string[]).includes(name))
      .map((name) => ({
        name: asWords(name),
        field: fields[name] as number,
        tell: (told as Record<string, Tell>)[name] ?? plain,
      })),
  }
}
/** `ReadWait` and `READ_WAIT` are both "read wait". */
const asWords = (name: string): string =>
  name === name.toUpperCase()
    ? name.replaceAll("_", " ").toLowerCase()
    : name.replaceAll(/(?<!^)([A-Z])/g, " $1").toLowerCase()
export function rowOf(words: Int32Array, row: number, { told }: Fields): Record<string, string> {
  const said: Record<string, string> = {}
  for (const { name, field, tell } of told) {
    const text = tell(words[row + field]!, row + field)
    if (text !== undefined) said[name] = text
  }
  return said
}

/** Who is on a list, a bit each. */
export function whoIn(words: Int32Array, at: number): readonly number[] {
  const slots: number[] = []
  for (let slot = 0; slot < MOST_PROCS; slot++)
    if ((words[at + (slot >>> 5)]! & (1 << (slot & 31))) !== 0) slots.push(slot)
  return slots
}
