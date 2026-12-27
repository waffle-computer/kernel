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
  if (differences.length === 0)
    return { lines: [], bad: ["Linux does the same, so `unlikeLinux` can go"] }
  const told = linuxVaries ? [] : differences.map((line) => INDENT + line)
  return { lines: [ON_LINUX + unlikeLinux].concat(told), bad: [] }
}
