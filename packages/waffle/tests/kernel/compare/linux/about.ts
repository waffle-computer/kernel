/** What a written answer says about real Linux: nothing when Linux does the same, and otherwise what differs, or why nobody can ask. */
import type { Case } from "../case.ts"
import type { OnLinux } from "./check.ts"
import { unlike } from "./in-common.ts"

/** Before the reason why Linux does something else. What differs follows, for both sides. */
export const ON_LINUX = "otherwise on Linux: "
/** Before the reason why nobody can ask Linux. Only a reader has checked such an answer. */
export const NOT_ASKED = "no Linux has checked this: "
const INDENT = "  "
export const isAboutLinux = (line: string): boolean =>
  line.startsWith(ON_LINUX) || line.startsWith(NOT_ASKED)

export interface AboutLinux {
  readonly lines: readonly string[]
  /** What somebody has to repair, in the case or in the kernel. */
  readonly bad: readonly string[]
}
/** Whether a write of `most` bytes may have this answer when there isn't enough room and nobody waits. */
function isOfRoom(difference: string, most: number): boolean {
  const [, answer, count] = /: +fd_write → (0, (\d+)|EAGAIN)$/.exec(difference) ?? []
  return (
    answer !== undefined && (count === undefined || (Number(count) > 0 && Number(count) <= most))
  )
}
const LISTED = /: +fd_readdir → 0, (\d+) bytes: (.*?)(?: \(\d+ times\))?$/
/** So many bytes of an entry are before its name. */
const ENTRY_BYTES = 24
/** Whether a list may have this answer that goes on from some place: a few of the names, and as many bytes as they need. */
function isOfPlace(difference: string, names: readonly string[]): boolean {
  const [, bytes, list] = LISTED.exec(difference) ?? []
  if (list === undefined) return false
  const listed = list === "" ? [] : list.split(", ").map((entry) => entry.split(" ", 1)[0]!)
  const needed = listed.reduce((all, name) => all + ENTRY_BYTES + name.length, 0)
  return needed === Number(bytes) && listed.every((name) => names.includes(name))
}
const mayDiffer = (difference: string, varies: NonNullable<Case["linuxVaries"]>): boolean =>
  "names" in varies ? isOfPlace(difference, varies.names) : isOfRoom(difference, varies.takesOf)
/** `answer` is what the case does here. */
export function aboutLinux(
  { unlikeLinux, linuxVaries }: Pick<Case, "unlikeLinux" | "linuxVaries">,
  answer: readonly string[],
  there: OnLinux,
): AboutLinux {
  if ("cannot" in there) {
    const bad = unlikeLinux
      ? [`it says why Linux does something else, but there: ${there.cannot}`]
      : []
    return { lines: [NOT_ASKED + there.cannot], bad }
  }
  const differences = unlike(answer, there.lines)
  if (unlikeLinux === undefined) return { lines: [], bad: differences }
  if (linuxVaries) {
    const bad = differences.filter((line) => !mayDiffer(line, linuxVaries))
    return { lines: [ON_LINUX + unlikeLinux], bad }
  }
  if (differences.length === 0)
    return { lines: [], bad: ["Linux does the same, so `unlikeLinux` can go"] }
  const told = differences.map((line) => INDENT + line)
  return { lines: [ON_LINUX + unlikeLinux].concat(told), bad: [] }
}
