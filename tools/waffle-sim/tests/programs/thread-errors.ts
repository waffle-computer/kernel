/** Every thread writes down a number of all that it can read of two errors of the engine. */
import type { Subject } from "../../threads/subject.ts"

export const Observed = { SAME: "thread-errors.same-in-each-thread" } as const

const failing: readonly (() => unknown)[] = [
  () => atob("*"),
  () => (undefined as unknown as { readonly field: unknown }).field,
]
function textOf(act: () => unknown): string {
  try {
    act()
  } catch (error) {
    const { stack, sourceURL, line, column } = error as Error & Readonly<Record<string, unknown>>
    return JSON.stringify([String(error), stack, sourceURL, line, column])
  }
  throw new Error("nothing was thrown")
}
/** The address of a program, which is another one in each thread and each process, would change it. */
function observed(): number {
  const text = failing.map(textOf).join("")
  return Array.from(text).reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) | 0, 0)
}

/** The setup has the first word, and then each actor has one. */
export const subject: Subject<null> = {
  sizes: [3 * Int32Array.BYTES_PER_ELEMENT],
  setUp(memories) {
    new Int32Array(memories[0]!)[0] = observed()
  },
  act({ me, memories, note }) {
    const words = new Int32Array(memories[0]!)
    words[me + 1] = observed()
    note(words[0]!)
  },
  nameOf: (_, address) => `${address} ${failing.map(textOf).join(" ")}`,
  noteOf: () => failing.map(textOf).join(" "),
  check(rules, { memories }) {
    const all = Array.from(new Int32Array(memories[0]!)).concat(observed())
    const isSame = all.every((number) => number === all[0])
    rules.always(Observed.SAME, isSame, "a thread sees another error", all.join(" "))
  },
}
