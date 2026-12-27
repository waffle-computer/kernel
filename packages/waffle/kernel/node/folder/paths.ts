/**
 * Paths of programs that lead into the folder. The kernel follows each path first, in its own files, and says where it can't go on.
 * From there this goes on in the folder. A link or `..` can lead out again, and then the kernel gets the rest.
 */
import { ELOOP, ENOENT, ENOTSUP } from "../../abi/wire.ts"
import { type CombinedCalls, F, FROM_ELSEWHERE, Kind, OUTSIDE } from "../../core.ts"
import type { Mounted, OpenFiles } from "./open-files.ts"
import { type Caller, May } from "./rights.ts"
import { callerOf } from "./rows.ts"
import { type Entry, MOST_LINKS, Walk } from "./walk.ts"

/** What a path has led to. It is open only as long as the call that asked for it runs. */
export interface Found {
  readonly end: Entry
  /** It knows the directory of the last name. */
  readonly walk: Walk
  readonly mounted: Mounted
  readonly caller: Caller
  /** The kernel's directory that stands for the folder. */
  readonly directory: number
}
/** A place in the folder where nothing is, by the last name of a path. The rest of it exists. */
export interface Gap extends Pick<Found, "mounted" | "caller" | "directory"> {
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
class Onward {
  constructor(
    readonly path: string,
    readonly links: number,
  ) {}
}
export const NO_TICKET = -1

export class Paths {
  constructor(
    private readonly calls: CombinedCalls,
    private readonly open: OpenFiles,
  ) {}

  /**
   * Makes a call with a path. `ask` lets the kernel try, first with the path as the program has given it. When that comes out of the
   * folder again, the kernel gets an absolute one. `slot` is the process that makes the call.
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
      const result = this.leading(() => ask(next))
      if (result !== OUTSIDE) return result
      const went = this.open.inFolder((mounted) => this.goOn(mounted, slot, inside))
      // It was unmounted in this moment, so the kernel has something else there now.
      if (went === undefined) continue
      if (!(went instanceof Onward)) return went
      next = went.path
      // To leave the folder counts as much as a link. Otherwise a path could go in and out for ever.
      links += went.links + 1
      if (links > MOST_LINKS) return -ELOOP
    }
  }
  /** What the kernel answers, and always `OUTSIDE` when a path leads into the folder. Whole calls hide that from programs. */
  leading<Result>(ask: () => Result | number): Result | number {
    const { outside } = this.calls.files.paths
    outside.directory = 0
    const result = ask()
    return outside.directory !== 0 && result === -ENOTSUP ? OUTSIDE : result
  }
  private goOn<Result>(
    mounted: Mounted,
    slot: number,
    inside: Inside<Result>,
  ): Result | Onward | number {
    const { kernel, files } = this.calls
    // What follows may look up other paths.
    const { directory, from, rest } = { ...files.paths.outside }
    const caller = callerOf(kernel, slot)
    const walk = (start: Entry): Result | Onward | number =>
      this.walk({ mounted, caller, directory }, start, rest, inside)
    if (from !== FROM_ELSEWHERE)
      return this.open.withFile(this.ticketOf(from), (file) => walk(file)) ?? -ENOENT
    const top = this.topOf(mounted, caller)
    return typeof top === "number" ? top : walk(top)
  }
  /** What the kernel has noted for a file of the folder. For all others, and for the errno of a call that wanted one, it is -1. */
  ticketOf(file: number): number {
    const { kernel } = this.calls
    if (file < 0 || kernel.fileWord(file, F.Kind) !== (Kind.FOLDER as number)) return NO_TICKET
    return kernel.fileWord(file, F.Aux)
  }
  /** The mode of the folder itself may have changed since it was mounted, and matters only when nobody but us looks at it. */
  private topOf({ folder, rights }: Mounted, caller: Caller): Entry | number {
    const { top } = folder
    const seen = rights.areComputers(caller) ? folder.seen : this.open.computer.look(top)
    return typeof seen === "number" ? seen : { file: top, seen, isShut: false }
  }
  private walk<Result>(
    where: Pick<Found, "mounted" | "caller" | "directory">,
    start: Entry,
    rest: string,
    { follow, found, absent }: Inside<Result>,
  ): Result | Onward | number {
    const { computer } = this.open
    const { mounted, caller, directory } = where
    const walk = new Walk(computer, mounted.folder, start, (seen) =>
      mounted.rights.may(seen, caller, May.SEARCH),
    )
    try {
      const end = walk.to(rest, follow)
      if (typeof end === "number") {
        const over = absent && end === -ENOENT ? walk.gap : undefined
        const { name, hasSlash } = walk
        return absent && over ? absent({ ...where, over, name, hasSlash }) : end
      }
      if ("out" in end) return this.goOut(directory, end.out, walk.links)
      if (end.file !== mounted.folder.top) return found({ ...where, end, walk })
      const seen = computer.look(end.file)
      return typeof seen === "number" ? seen : found({ ...where, end: { ...end, seen }, walk })
    } finally {
      walk.close()
    }
  }
  /** The rest of a path that has left the folder begins at the root, or at the directory above the mount. */
  private goOut(directory: number, rest: string, links: number): Onward | number {
    if (rest.startsWith("/")) return new Onward(rest, links)
    const { files } = this.calls
    const above = files.pathOf(files.paths.above(directory))
    return typeof above === "number" ? above : new Onward(`${above}/${rest}`, links)
  }
}
