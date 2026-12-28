/** What a written answer says about real Linux: nothing when Linux does the same, and otherwise what differs, or why nobody can ask. */
import type { Case } from "../case.ts"
import type { OnLinux } from "./check.ts"
import { bytesOfPart, isCutOff, type Listed } from "../look/entries.ts"
import { partsOf, type Unlike, unlike } from "./in-common.ts"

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
interface List {
  readonly bytes: number
  readonly isCut: boolean
}
/** A list that goes on from some place or has little room: some of these entries, each once, and as many bytes as they need. */
function listOf(call: string, entries: readonly Listed[]): List | undefined {
  const [, bytes, text] = LISTED.exec(call) ?? []
  if (text === undefined) return undefined
  const parts = partsOf(text).filter((part) => part !== "")
  const [whole, starts] = [parts.filter((part) => !isCutOff(part)), parts.filter(isCutOff)]
  const listed = entries.filter((entry) => whole.includes(entry.text))
  const others = entries.filter((entry) => !listed.includes(entry))
  const isRight =
    // As many as there are, so none is unknown or there twice.
    listed.length === whole.length &&
    starts.every((start) => others.some((entry) => entry.start(bytesOfPart(start)) === start))
  const needed = listed
    .map((entry) => entry.bytes)
    .concat(starts.map(bytesOfPart))
    .reduce((all, some) => all + some, 0)
  return isRight && needed === Number(bytes)
    ? { bytes: needed, isCut: starts.length > 0 }
    : undefined
}
/** One that was cut off has taken all the room, so the other one can't be longer. */
const hasRoomFor = (one: List, other: List): boolean => !one.isCut || other.bytes <= one.bytes
type Pair = Unlike["calls"][number]
/** Whether either answer is one that the call may have. */
function mayDiffer([here, there]: Pair, varies: NonNullable<Case["linuxVaries"]>): boolean {
  if (here === undefined || there === undefined) return false
  if ("takesOf" in varies) return [here, there].every((call) => isOfRoom(call, varies.takesOf))
  const [one, other] = [listOf(here, varies.entries), listOf(there, varies.entries)]
  if (!one || !other) return false
  return hasRoomFor(one, other) && hasRoomFor(other, one)
}
const nameOf = (call: string | undefined): string | undefined => call?.split(" ")[0]
/** Linux makes the same calls, whatever they answer. Without that no reason counts. */
const isSameCall = ([here, there]: Pair): boolean => nameOf(here) === nameOf(there)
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
  const strays = all.calls.filter((pair) => !isSameCall(pair))
  if (strays.length > 0)
    return { lines: [], bad: linesOf({ calls: strays, here: [], onLinux: [] }) }
  if (linuxVaries) {
    const calls = all.calls.filter((pair) => !mayDiffer(pair, linuxVaries))
    return { lines: [ON_LINUX + unlikeLinux], bad: linesOf({ ...all, calls }) }
  }
  const differences = linesOf(all)
  if (differences.length === 0)
    return { lines: [], bad: ["Linux does the same, so `unlikeLinux` can go"] }
  const told = differences.map((line) => INDENT + line)
  return { lines: [ON_LINUX + unlikeLinux].concat(told), bad: [] }
}
