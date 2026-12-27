/**
 * Paths of programs that lead into the folder. The kernel follows each path first, in its own files, and says where it can't go on.
 * From there this goes on in the folder. A link or `..` can lead out again, and then the kernel gets the rest.
 */
import { ELOOP, ENOENT } from "../../abi/wire.ts"
import { NO_TICKET } from "../../core/shared-numbers.ts"
import { Arrived, type Core, type Where } from "./core.ts"
import type { Mounted, OpenFiles } from "./open-files.ts"
import { type Caller, May } from "./rights.ts"
import { type Entry, MOST_LINKS, Walk } from "./walk.ts"

/** What a path has led to. It is open only as long as the call that asked for it runs. */
export interface Found extends Where {
  readonly end: Entry
  /** It knows the directory of the last name. */
  readonly walk: Walk
  readonly mounted: Mounted
}
/** A place in the folder where nothing is, by the last name of a path. The rest of it exists. */
export interface Gap extends Where {
  readonly mounted: Mounted
  readonly over: Entry
  readonly name: string
  /** Whether the path says that a directory is meant. */
  readonly hasSlash: boolean
}
/** How a call goes on in the folder. */
export interface Inside<Result> {
  /** Whether a link at the end of the path is followed. */
  readonly follow: boolean
  readonly found: (found: Found) => Result
  /** What to do when only the last name of the path is missing. Usually that is `ENOENT` like all else that isn't there. */
  readonly absent?: (gap: Gap) => Result | number
}
/** The path goes on in the kernel's files. */
export class Left {
  constructor(
    /** At the root, or without a slash in front at the directory above the folder. */
    readonly rest: string,
    /** So many links have led it here since it came into the folder. */
    readonly links: number,
  ) {}
}
const SLASH = "/"

export class Paths {
  constructor(
    readonly open: OpenFiles,
    readonly core: Core,
  ) {}

  /**
   * Makes a call with a path that `ask` lets the kernel follow, first as the program has given it. When that comes out of the folder
   * again, the kernel gets an absolute one.
   */
  through<Result>(
    slot: number,
    path: string,
    ask: (path: string) => Result | number,
    inside: Inside<Result>,
  ): Result | number {
    let next = path
    let links = 0
    for (;;) {
      const at = this.core.follow(slot, () => ask(next))
      if (!(at instanceof Arrived)) return at
      const went = this.goOn(at, inside)
      // It was unmounted in this moment, so the kernel has something else there now.
      if (went === undefined) continue
      if (!(went instanceof Left)) return went
      const onward = this.pathAfter(at.where, went)
      if (typeof onward === "number") return onward
      next = onward
      // To leave the folder counts as much as a link. Otherwise a path could go in and out for ever.
      links += went.links + 1
      if (links > MOST_LINKS) return -ELOOP
    }
  }
  private pathAfter(where: Where, { rest }: Left): string | number {
    if (rest.startsWith(SLASH)) return rest
    const mount = this.core.pathOf(where)
    if (typeof mount === "number") return mount
    return mount.slice(0, mount.lastIndexOf(SLASH) + 1) + rest
  }

  /** Goes on with a path where it has come into the folder. Undefined when that isn't mounted any more. */
  goOn<Result>(at: Arrived, inside: Inside<Result>): Result | Left | number | undefined {
    return this.open.inFolder((mounted) => {
      const { where, from, rest } = at
      const walk = (start: Entry): Result | Left | number =>
        this.walk(where, mounted, start, rest, inside)
      if (from !== NO_TICKET) return this.open.withFile(from, walk) ?? -ENOENT
      const top = this.topOf(mounted, where.caller)
      return typeof top === "number" ? top : walk(top)
    })
  }
  /** The mode of the folder itself may have changed since it was mounted, and matters only when nobody but us looks at it. */
  private topOf({ folder, rights }: Mounted, caller: Caller): Entry | number {
    const { top } = folder
    const seen = rights.areComputers(caller) ? folder.seen : this.open.computer.look(top)
    return typeof seen === "number" ? seen : { file: top, seen, isShut: false }
  }
  private walk<Result>(
    where: Where,
    mounted: Mounted,
    start: Entry,
    rest: string,
    { follow, found, absent }: Inside<Result>,
  ): Result | Left | number {
    const { computer } = this.open
    const walk = new Walk(computer, mounted.folder, start, (seen) =>
      mounted.rights.may(seen, where.caller, May.SEARCH),
    )
    try {
      const end = walk.to(rest, follow)
      if (typeof end === "number") {
        const over = absent && end === -ENOENT ? walk.gap : undefined
        const { name, hasSlash } = walk
        return absent && over ? absent({ ...where, mounted, over, name, hasSlash }) : end
      }
      if ("out" in end) return new Left(end.out, walk.links)
      if (end.file !== mounted.folder.top) return found({ ...where, mounted, end, walk })
      const seen = computer.look(end.file)
      return typeof seen === "number"
        ? seen
        : found({ ...where, mounted, end: { ...end, seen }, walk })
    } finally {
      walk.close()
    }
  }
}
