/** Calls that change names, with the core in TypeScript. It gets each path again once that has left the folder. */
import { Stat } from "../../../abi/calls.ts"
import { ENOENT, EXDEV } from "../../../abi/wire.ts"
import type { CombinedCalls } from "../../../core.ts"
import type { Task } from "../../../worker/task/task.ts"
import { Arrived } from "../core.ts"
import { directoryOf, type Named, nameOf, SLASH, split } from "../last-names.ts"
import type { Paths } from "../paths.ts"

interface Path {
  readonly dirfd: number
  readonly path: string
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
  one(p: Task, at: Path, own: (path: string) => number, inside: (named: Named) => number): number {
    const result = this.paths.core.follow(p.home, () => own(at.path))
    if (!(result instanceof Arrived)) return result
    return this.find(p, at, (found) =>
      typeof found === "string" ? this.again(p, () => own(found), -ENOENT) : inside(found),
    )
  }
  /** The same with two paths, which have to lead to the same disk. */
  two(
    p: Task,
    from: Path,
    to: Path,
    own: (from: string, to: string) => number,
    inside: (from: Named, to: Named) => number,
  ): number {
    const result = this.paths.core.follow(p.home, () => own(from.path, to.path))
    if (!(result instanceof Arrived)) return result
    return this.find(p, from, (one) =>
      this.find(p, to, (other) => {
        if (typeof one === "string" && typeof other === "string")
          return this.again(p, () => own(one, other), -EXDEV)
        return typeof one === "string" || typeof other === "string" ? -EXDEV : inside(one, other)
      }),
    )
  }
  /**
   * The path has led through the folder and out again, so this is for the kernel's files after all. It leads to the folder only when that
   * is the name itself, or when somebody has changed the way meanwhile.
   */
  private again(p: Task, own: () => number, otherwise: number): number {
    const result = this.paths.core.follow(p.home, own)
    return result instanceof Arrived ? otherwise : result
  }
  /** Hands `use` the name in the folder, or a path without a way through the folder. Both are only good until it returns. */
  private find(p: Task, { dirfd, path }: Path, use: (at: Named | string) => number): number {
    const { above, last } = split(path)
    let own: string | undefined
    const look = (next: string): number => {
      own = next
      return this.look(p, dirfd, next, true, this.seen)
    }
    const inside = directoryOf(last, (named) => {
      own = undefined
      return use(named)
    })
    const result = this.paths.through(p.home, above, look, inside)
    if (own === undefined || result < 0) return result
    return use(`${own}${SLASH}${nameOf(last)}`)
  }
}
