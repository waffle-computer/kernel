import { decodePathBytes } from "../../core/path-bytes.js"
import type { FollowedLink } from "../engine-helpers.js"

function namesOf(path: string): string[] {
  return path.split("/").filter((name) => name !== "")
}

/**
 * Every name `path` goes by on a walk that followed `links`, in the order the loader is asked:
 *
 * 1. As the last final link spells it, with links to directories left as they are written:
 *    `/lib/libz.so -> libz.so.1` is `/lib/libz.so.1`, also when `/lib` is a link. Without a final
 *    link that is `path` itself.
 * 2. The place itself, with every link taken out: `/usr/lib/libz.so.1`.
 * 3. After each link followed, the last one first: the link's target in place of the link, and the
 *    names that were still left.
 * 4. `path` as it was asked for.
 *
 * Each name is relative where `path` and the links are, and may hold `.` and `..`.
 */
export function namesAlongLinks(path: string, links: readonly FollowedLink[]): string[] {
  /** The names left to walk, the next one last. */
  let rest = namesOf(path).toReversed()
  /** The way walked so far: with links to directories as they are written, and without links. */
  let written = path.startsWith("/") ? "/" : ""
  let plain = written
  /** The links whose target is being walked: how many names follow each, and its own name. */
  const inside: { readonly left: number; readonly written: string }[] = []
  const leaveTargets = () => {
    while (inside.at(-1)?.left === rest.length) written = inside.pop()!.written
  }
  const ending = (left: string[]) => left.toReversed().join("/")
  let first = path
  const spelled = [path]
  for (const { target, left } of links) {
    while (rest.length > left + 1) {
      const name = rest.pop()!
      written += `${name}/`
      plain += `${name}/`
      leaveTargets()
    }
    const link = rest.pop()!
    if (left > 0) inside.push({ left, written: `${written}${link}/` })
    const text = decodePathBytes(target)
    if (text.startsWith("/")) written = plain = "/"
    rest = rest.concat(namesOf(text).toReversed())
    const name = written + ending(rest)
    spelled.push(name)
    if (left === 0) first = name
    leaveTargets()
  }
  return Array.from(new Set([first, plain + ending(rest)].concat(spelled.toReversed())))
}
