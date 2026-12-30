/**
 * Calls that make, remove or move a name. They want the directory of the last name in a path, and leave alone what the name stands for.
 * So the name goes to the computer as it is, which decides in one step whether there is something and what it is.
 */
import { EACCES, ENOENT } from "../../abi/wire.ts"
import { type Gap, type Inside, Left } from "./paths.ts"
import { May } from "./rights.ts"

/** The last name of a path that leads into the folder, whether there is something or not. */
export type Named = Gap
export type LastName = Pick<Named, "name" | "hasSlash">

export const SLASH = "/"
/** Names that stand for a directory which has another name. Nobody can change those. */
export const DOTS: ReadonlySet<string> = new Set([".", ".."])
/** The name for the computer, with the slash that says that only a directory is meant. */
export const nameOf = ({ name, hasSlash }: LastName): string => (hasSlash ? name + SLASH : name)

/** A path that has left the folder on the way to its last name, with that name. */
export const withLast = ({ rest, links }: Left, last: LastName): Left =>
  new Left(rest + SLASH + nameOf(last), links)

/** The path of the directory, and the name in it. A path that has none ends at the directory where it begins. */
export function split(path: string): { readonly above: string; readonly last: LastName } {
  let end = path.length
  while (end > 0 && path[end - 1] === SLASH) end--
  const from = path.lastIndexOf(SLASH, end - 1) + 1
  const last = { name: path.slice(from, end) || ".", hasSlash: end < path.length }
  return { above: path.slice(0, from) || ".", last }
}
/** How the path of the directory goes on. What `use` gets is only good until it returns. */
export const directoryOf = <Result>(
  last: LastName,
  use: (named: Named) => Result,
): Inside<Result | number> => ({
  follow: true,
  found: ({ end, ...where }) => {
    if (end.isShut) return -ENOENT
    if (!where.mounted.rights.may(end.seen, where.caller, May.SEARCH)) return -EACCES
    return use({ ...where, over: end, ...last })
  },
})
