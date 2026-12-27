/**
 * Calls that make, remove or move a name. They want the directory of the last name in a path, and leave alone what the name stands for.
 * So the name goes to the computer as it is, which decides in one step whether there is something and what it is.
 */
import { Stat } from "../../abi/calls.ts"
import { EACCES, ENOENT, EXDEV } from "../../abi/wire.ts"
import { type CombinedCalls, OUTSIDE, type Task } from "../../core.ts"
import type { Gap, Paths } from "./paths.ts"
import { May } from "./rights.ts"

/** The last name of a path that leads into the folder, whether there is something or not. */
export type Named = Omit<Gap, "directory">

const SLASH = "/"
/** Names that stand for a directory which has another name. Nobody can change those. */
export const DOTS: ReadonlySet<string> = new Set([".", ".."])
/** The name for the computer, with the slash that says that only a directory is meant. */
export const nameOf = ({ name, hasSlash }: Named): string => (hasSlash ? name + SLASH : name)

/** The path of the directory, the name in it, and whether there is a slash behind that. */
function split(path: string): readonly [over: string, name: string, hasSlash: boolean] {
  let end = path.length
  while (end > 0 && path[end - 1] === SLASH) end--
  const from = path.lastIndexOf(SLASH, end - 1) + 1
  return [path.slice(0, from) || ".", path.slice(from, end), end < path.length]
}

export class LastNames {
  /** How the kernel looks for a path in its own files. Not its `access`, which asks whatever stands in front of `stat`. */
  private readonly look: CombinedCalls["stat"]
  /** What it says about them, which nobody needs. */
  private readonly seen = new Stat()
  /** Before anything stands in front of the kernel's calls. */
  constructor(
    calls: CombinedCalls,
    private readonly paths: Paths,
  ) {
    this.look = calls.stat.bind(calls)
  }

  /** A call with one path: `own` makes it in the kernel's files, and `inside` in the folder. */
  one(
    p: Task,
    dirfd: number,
    path: string,
    own: (path: string) => number,
    inside: (named: Named) => number,
  ): number {
    const result = this.paths.leading(() => own(path))
    if (result !== OUTSIDE) return result
    return this.find(p, dirfd, path, (at) =>
      typeof at === "string" ? this.again(() => own(at), -ENOENT) : inside(at),
    )
  }
  /** The same with two paths, which have to lead to the same disk. */
  two(
    p: Task,
    from: { readonly dirfd: number; readonly path: string },
    to: { readonly dirfd: number; readonly path: string },
    own: (from: string, to: string) => number,
    inside: (from: Named, to: Named) => number,
  ): number {
    const result = this.paths.leading(() => own(from.path, to.path))
    if (result !== OUTSIDE) return result
    return this.find(p, from.dirfd, from.path, (one) =>
      this.find(p, to.dirfd, to.path, (other) => {
        if (typeof one === "string" && typeof other === "string")
          return this.again(() => own(one, other), -EXDEV)
        return typeof one === "string" || typeof other === "string" ? -EXDEV : inside(one, other)
      }),
    )
  }
  /**
   * The path has led through the folder and out again, so this is for the kernel's files after all. It leads to the folder only when that
   * is the name itself, or when somebody has changed the way meanwhile.
   */
  private again(own: () => number, otherwise: number): number {
    const result = this.paths.leading(own)
    return result === OUTSIDE ? otherwise : result
  }
  /** Hands `use` the name in the folder, or a path without a way through the folder. Both are only good until it returns. */
  private find(p: Task, dirfd: number, path: string, use: (at: Named | string) => number): number {
    const [above, name, hasSlash] = split(path)
    let own: string | undefined
    const look = (next: string): number => {
      own = next
      return this.look(p, dirfd, next, true, this.seen)
    }
    const result = this.paths.through(p.home, above, look, {
      follow: true,
      found: ({ end, mounted, caller }) => {
        own = undefined
        if (end.isShut) return -ENOENT
        if (!mounted.rights.may(end.seen, caller, May.SEARCH)) return -EACCES
        return use({ over: end, name, hasSlash, mounted, caller })
      },
    })
    if (own === undefined || result < 0) return result
    return use(`${own}${SLASH}${name}${hasSlash ? SLASH : ""}`)
  }
}
