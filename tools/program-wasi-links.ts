// Follows a guest's path one name at a time, as the kernel does. `..` then means the directory above the
// one that a link leads to, and not the name before it in the path.
import { ELOOP, ENOENT, ENOTDIR } from "../packages/waffle/core/control/errno.ts"
import { FT_DIR } from "../packages/waffle/core/wasi/preview1-flags.ts"

export const FT_LINK = 7
/** Preview 1's answer for a path that leaves the directory of its descriptor. Nothing here knows what is above that. */
const ENOTCAPABLE = 76
/** So many links one path may go through, in the kernel and on Linux. */
const MOST_LINKS = 40
const SLASH = "/"
const PARENT = ".."

/** A place without links on the way to it: the names down from a descriptor, or else from the root. */
export interface Place {
  readonly fd?: number
  readonly names: readonly string[]
}
export const ROOT: Place = { names: [] }

/** What the walk asks about a place without following a link there. A negative number is an errno. */
export interface Files {
  readonly typeOf: (place: Place) => number
  readonly linkOf: (place: Place) => string | number
}
interface Walk {
  /** Whether a link at the end is followed. */
  readonly follow: boolean
  /** Whether a slash at the end stands for the directory there. Else the caller hears of the slash. */
  readonly slashFollows: boolean
}
export interface Found extends Place {
  readonly hasSlash: boolean
}

export const namesOf = (path: string): string[] =>
  path.split(SLASH).filter((name) => name !== "" && name !== ".")
/** `.` or `..` when the path ends in that, and so in no name. */
export const dotsOf = (path: string): string | undefined => /(?:^|\/)(\.\.?)\/*$/.exec(path)?.[1]

/** Where `path` leads to from the directory `start`, or an errno. The last name need not exist. */
export function walk(
  files: Files,
  start: Place,
  path: string,
  { follow, slashFollows }: Walk,
): Found | number {
  if (path === "") return ENOENT
  let here = path.startsWith(SLASH) ? ROOT : start
  let rest = namesOf(path)
  let end = path
  let links = 0
  while (rest.length > 0) {
    const [name, ...after] = rest as [string, ...string[]]
    rest = after
    if (name === PARENT) {
      if (here.fd !== undefined && here.names.length === 0) return ENOTCAPABLE
      here = { ...here, names: here.names.slice(0, -1) }
      continue
    }
    const next = { ...here, names: here.names.concat(name) }
    const hasSlash = end.endsWith(SLASH)
    const isLast = rest.length === 0
    const isDirectory = !isLast || dotsOf(end) !== undefined || (hasSlash && slashFollows)
    if (!isDirectory && (hasSlash || !follow)) return { ...next, hasSlash }
    const type = files.typeOf(next)
    if (type === FT_LINK) {
      if (++links > MOST_LINKS) return ELOOP
      const text = files.linkOf(next)
      if (typeof text === "number") return -text
      if (text.startsWith(SLASH)) here = ROOT
      rest = namesOf(text).concat(rest)
      // What was behind the name of the link stays behind its text.
      if (isLast) end = text + end.slice(end.lastIndexOf(name) + name.length)
      continue
    }
    // The call itself says what is wrong with the last name.
    if (!isDirectory) return { ...next, hasSlash }
    if (type < 0) return -type
    if (type !== FT_DIR) return ENOTDIR
    here = next
  }
  return { ...here, hasSlash: false }
}
