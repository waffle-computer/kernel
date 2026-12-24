import { wrongAgainst } from "./harm.ts"
import type { Medium } from "./medium.ts"
import type { State } from "./states.ts"
import type { FoundEntry } from "./volume-program.ts"
import { ROOT_BYTES } from "./whole-roots.ts"

const BLOCK = 4096

/** The first words of both root records, with their numbers and marks. */
export function rootsOf(medium: Medium): string {
  return [0, 1]
    .map((block) => {
      const words = new Uint32Array(ROOT_BYTES / 4)
      medium.read(new Uint8Array(words.buffer), block * BLOCK)
      return `block ${block}: ${Array.from(words, (word) => word.toString(16)).join(" ")}`
    })
    .join("\n")
}

/** What a mount shows: a line for each name, and the paths of the files that it cannot read. */
export interface Shown {
  readonly lines: ReadonlySet<string>
  readonly unread: readonly string[]
}

/** The first word of each page of the files that no state has. */
export function pagesOf(
  found: readonly FoundEntry[],
  { lines }: Shown,
  states: readonly State[],
): string {
  const paths = Array.from(lines)
    .filter((line) => !states.some((state) => state.lines.includes(line)))
    .map((line) => line.slice(0, line.indexOf(" ")))
  return found
    .filter(({ path }) => paths.includes(path))
    .map(({ path, bytes }) => {
      const words = new Uint32Array(bytes.slice(0, bytes.length & -4).buffer)
      return `${path}: ${Array.from({ length: Math.ceil(words.length / 1024) }, (_, page) => words[page * 1024]!.toString(16)).join(" ")}`
    })
    .join("\n")
}

/** What is wrong with each of the last states, and what they say of the first file that differs. */
export function whyNone(states: readonly State[], { lines, unread }: Shown): string {
  const reasons = states.map(
    (state, index) => `${index}: ${wrongAgainst(state.lines, lines, unread)}`,
  )
  const all = Array.from(new Set(states.flatMap((state) => state.lines)))
  const strange = Array.from(lines).filter((line) => !all.includes(line))
  return `unread ${unread.join(" ")}\n${reasons.slice(-12).join("\n")}\nin no state: ${strange.join("; ")}\nlast state:\n${states.at(-1)!.lines.join("\n")}\nshown:\n${Array.from(lines).join("\n")}`
}
