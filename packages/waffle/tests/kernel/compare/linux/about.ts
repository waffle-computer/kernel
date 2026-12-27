/** What a written answer says about real Linux: nothing when Linux does the same, and otherwise what differs, or why nobody can ask. */
import type { Case } from "../case.ts"
import type { OnLinux } from "./check.ts"
import { type Unlike, unlike } from "./in-common.ts"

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
function isOfRoom(call: string, most: number): boolean {
  const [, answer, count] = /^fd_write → (0, (\d+)|EAGAIN)$/.exec(call) ?? []
  return (
    answer !== undefined && (count === undefined || (Number(count) > 0 && Number(count) <= most))
  )
}
const LISTED = /^fd_readdir → 0, (\d+) bytes: (.*)$/
/** So many bytes of an entry are before its name. */
const ENTRY_BYTES = 24
/** Whether a list may have this answer that goes on from some place: some of the entries, each once, and as many bytes as they need. */
function isOfPlace(call: string, entries: readonly string[]): boolean {
  const [, bytes, list] = LISTED.exec(call) ?? []
  if (list === undefined) return false
  const listed = list === "" ? [] : list.split(", ")
  const needed = listed.reduce((all, entry) => all + ENTRY_BYTES + entry.indexOf(" "), 0)
  const isEachOnce = new Set(listed).size === listed.length
  return isEachOnce && needed === Number(bytes) && listed.every((entry) => entries.includes(entry))
}
/** The same call has to be there on both sides, and either answer has to be one that it may have. */
const mayDiffer = (
  sides: Unlike["calls"][number],
  varies: NonNullable<Case["linuxVaries"]>,
): boolean =>
  sides.every(
    (call) =>
      call !== undefined &&
      ("entries" in varies ? isOfPlace(call, varies.entries) : isOfRoom(call, varies.takesOf)),
  )
const [HERE, THERE] = ["here:  ", "Linux: "] as const
/** All that differs, for a reader. */
function linesOf({ calls, here, onLinux }: Unlike): readonly string[] {
  const own = calls.flatMap(([call]) => call ?? []).concat(here)
  const others = calls.flatMap(([, call]) => call ?? []).concat(onLinux)
  return own.map((line) => HERE + line).concat(others.map((line) => THERE + line))
}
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
  const all = unlike(answer, there.lines)
  if (unlikeLinux === undefined) return { lines: [], bad: linesOf(all) }
  if (linuxVaries) {
    const calls = all.calls.filter((sides) => !mayDiffer(sides, linuxVaries))
    return { lines: [ON_LINUX + unlikeLinux], bad: linesOf({ ...all, calls }) }
  }
  const differences = linesOf(all)
  if (differences.length === 0)
    return { lines: [], bad: ["Linux does the same, so `unlikeLinux` can go"] }
  const told = differences.map((line) => INDENT + line)
  return { lines: [ON_LINUX + unlikeLinux].concat(told), bad: [] }
}
