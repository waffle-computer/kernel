/**
 * Follows a path in a mounted folder, one name at a time, and never leaves the folder. Programs choose the paths, and they may change
 * the folder while somebody walks in it, as any other process of the computer may. So no paths are compared here, and nothing is
 * looked at by its name first and used by its name later: a step opens one name in a directory that is open already, and what is
 * decided is decided about the file that it has opened.
 *
 * A link says a path of the program's system, not of the computer, and `..` in the folder itself leads to that system too. Both end
 * the walk with `Out`, and the kernel goes on from there in its own files.
 */
import { EACCES, EINVAL, ELOOP, ENOENT, ENOTDIR } from "../../abi/wire.ts"
import { type Computer, isSame, type Seen, Type, typeOf } from "./computer.ts"
import { isStorage } from "./systems.ts"

/** What a mount has, as long as it is there. */
export interface Folder {
  /** A descriptor of it. */
  readonly top: number
  readonly seen: Seen
  /** The number of the computer's mount through which it was opened. */
  readonly mount: number
  /** Whether a program may go into other file systems that are mounted in the folder. */
  readonly crossMounts: boolean
}
/** A file that is open, by name only. */
export interface Entry {
  readonly file: number
  readonly seen: Seen
  /**
   * Whether another file system begins here that programs may not enter. They see an empty directory. It is undefined until
   * somebody has to know, because the question costs as much as a step.
   */
  isShut?: boolean | undefined
}
/** The path goes on in the program's own files, from the directory above the mount unless it is absolute. */
export interface Out {
  readonly out: string
}
/** Whether the program may look up names in this directory, as far as the computer doesn't say so itself. */
export type MaySearch = (directory: Seen) => boolean

/** So many links of one path are followed, as in the kernel's own files. */
export const MOST_LINKS = 40
/** A walk has no more directories open than this. Above them it has to climb. */
const MOST_OPEN = 64
/** So often a climb is repeated when somebody moves directories meanwhile. */
const CLIMBS = 8
const SLASH = "/"
const SLASH_CODE = 47
const ONLY_SLASHES = /^\/*$/

const isDirectory = ({ seen }: Entry): boolean => typeOf(seen) === Type.DIRECTORY
const areSame = (some: readonly Seen[], others: readonly Seen[]): boolean =>
  some.length === others.length && some.every((one, i) => isSame(one, others[i]!))

/** One path at a time. Whoever makes it has to `close` it. */
export class Walk {
  /** What it has opened, each in the one before, and the first in `start`. */
  private way: Entry[] = []
  private isOwnStart = false
  /** How many links it has followed. */
  links = 0
  /** The last name that it has looked for. Without one, the path has led to a directory that was open before. */
  name = ""
  /** Whether nothing but this last name of the path was missing, and whether a slash behind it asks for a directory. */
  private isGap = false
  hasSlash = false

  constructor(
    private readonly computer: Computer,
    private readonly folder: Folder,
    /** Where a relative path begins: the folder, or what a program has open in it. */
    private start: Entry,
    private readonly maySearch: MaySearch,
  ) {}
  private get here(): Entry {
    return this.way.at(-1) ?? this.start
  }
  /**
   * After `to` has answered `ENOENT`: the directory in which only the last name of the path is missing, so that one can make it there.
   * Undefined when it had another reason.
   */
  get gap(): Entry | undefined {
    return this.isGap && this.admit() === 0 && !this.here.isShut ? this.here : undefined
  }
  /** The directory that has the last name. */
  get over(): Entry {
    return this.way.at(-2) ?? this.start
  }
  close(): void {
    this.closeWay()
    if (this.isOwnStart) this.computer.close(this.start.file)
  }
  private closeWay(): void {
    for (const { file } of this.way) this.computer.close(file)
    this.way = []
  }

  /** What the path leads to, -errno, or where it leaves the folder. With `follow` also a link at its end is followed. */
  to(path: string, follow: boolean): Entry | Out | number {
    let rest = path
    for (;;) {
      let from = 0
      while (rest.charCodeAt(from) === SLASH_CODE) from++
      if (rest !== "" && !isDirectory(this.here)) return this.refused(-ENOTDIR)
      if (from === rest.length) return this.end()
      if (!this.maySearch(this.here.seen)) return this.refused(-EACCES)
      const slash = rest.indexOf(SLASH, from)
      const until = slash < 0 ? rest.length : slash
      this.name = rest.slice(from, until)
      rest = rest.slice(until)
      const next = this.step(this.name, rest, follow)
      if (typeof next !== "string") return next
      rest = next
    }
  }
  /** What is left of the path after this name, or how the walk ends. */
  private step(name: string, rest: string, follow: boolean): string | Out | number {
    if (name === ".") return rest
    if (name === "..") return this.up(rest)
    if (this.here.isShut) return -ENOENT
    const next = this.opened(this.computer.open(this.here.file, name))
    if (typeof next === "number") {
      this.isGap = next === -ENOENT && ONLY_SLASHES.test(rest)
      this.hasSlash = rest !== ""
      return this.refused(next)
    }
    if (this.folder.crossMounts) next.isShut = this.isOther(next)
    this.way.push(next)
    if (typeOf(next.seen) === Type.LINK && (follow || rest !== "")) return this.through(name, rest)
    // The last name stays with its directory, which `over` says.
    if (rest === "" || this.way.length <= MOST_OPEN) return rest
    return this.admit() || this.forget(rest)
  }
  private forget(rest: string): string {
    this.startHere()
    return rest
  }
  private opened(file: number): Entry | number {
    if (file < 0) return file
    const seen = this.computer.look(file)
    if (typeof seen !== "number") return { file, seen }
    this.computer.close(file)
    return seen
  }
  /** Goes on with what the link says that is `here`. */
  private through(name: string, rest: string): string | Out | number {
    const link = this.end()
    if (typeof link === "number") return link
    if (++this.links > MOST_LINKS) return -ELOOP
    this.way.pop()
    this.computer.close(link.file)
    // The text is read by the name, which may be another link by now, or none. Then this is the step to take.
    const text = this.computer.textOf(this.here.file, name)
    if (text === -EINVAL) return name + rest
    if (typeof text === "number") return text
    return text.startsWith(SLASH) ? { out: text + rest } : text + rest
  }
  private up(rest: string): string | Out | number {
    const errno = this.admit()
    if (errno !== 0) return errno
    const left = this.way.pop()
    if (left) {
      this.computer.close(left.file)
      return rest
    }
    if (this.isTop(this.start)) return { out: `.${rest}` }
    const above = this.opened(this.computer.openAbove(this.start.file))
    if (typeof above === "number") return above
    this.way.push(above)
    this.startHere()
    const lost = this.climb(above)
    if (lost !== 0) return lost
    // Whoever gets from there to the top is in the same mount, or came through others that he may enter.
    above.isShut = false
    return rest
  }
  /** Lets go of all directories but the last one. */
  private startHere(): void {
    const here = this.way.pop()!
    this.close()
    this.start = here
    this.isOwnStart = true
  }

  /**
   * 0 when this directory is below the folder's top, and otherwise -errno. The one that it was reached from may have been moved out of
   * the folder since it was opened, and then this one was never in it. While somebody climbs, directories can be moved so that he
   * gets to the top although there was no moment when all of them were below it. That can't be so when he gets there twice on the same
   * way.
   */
  private climb(from: Entry): number {
    let before = this.trail(from)
    for (let climbs = 1; climbs < CLIMBS; climbs++) {
      const now = this.trail(from)
      if (typeof now === "number") return now
      if (typeof before !== "number" && areSame(before, now)) return 0
      before = now
    }
    return -ENOENT
  }
  /** All directories from this one up to the folder's top. */
  private trail(from: Entry): readonly Seen[] | number {
    const trail: Seen[] = []
    let here = from
    try {
      for (;;) {
        trail.push(here.seen)
        if (this.isTop(here)) return trail
        const above = this.opened(this.computer.openAbove(here.file))
        if (typeof above === "number") return above
        const isEnd = isSame(above.seen, here.seen) && this.areInOneMount(above, here)
        if (here !== from) this.computer.close(here.file)
        here = above
        // Only the computer's own root is above itself.
        if (isEnd) return -ENOENT
      }
    } finally {
      if (here !== from) this.computer.close(here.file)
    }
  }
  private areInOneMount(one: Entry, other: Entry): boolean {
    return this.computer.mountOf(one.file) === this.computer.mountOf(other.file)
  }
  /** The same directory can also be mounted once more somewhere in the folder. */
  private isTop({ file, seen }: Entry): boolean {
    const { folder } = this
    if (file === folder.top) return true
    return isSame(seen, folder.seen) && this.computer.mountOf(file) === folder.mount
  }

  /**
   * 0 when the program may know of what is `here`, and -errno otherwise. All that a walk says comes after this, but for `ENOENT`,
   * which is also right for what is hidden. It is not asked at each step. From one mount down into another one there is no way
   * down into the first again, so what is in the folder's mount has only been reached through that.
   */
  private admit(): number {
    const { here } = this
    if (here.isShut !== undefined) return 0
    const isInside = this.isInside(here)
    if (typeof isInside === "number") return isInside
    if (!isInside && this.isInside(this.over) !== true) return -ENOENT
    here.isShut = !isInside
    return 0
  }
  private isInside({ file, isShut }: Entry): boolean | number {
    if (isShut !== undefined) return !isShut
    const mount = this.computer.mountOf(file)
    return mount < 0 ? mount : mount === this.folder.mount
  }
  /** Whether a step has led into a file system that is for no program. */
  private isOther({ file, seen }: Entry): boolean {
    if (seen.dev === this.here.seen.dev) return false
    const system = this.computer.systemOf(file)
    return typeof system === "number" || !isStorage(system)
  }
  /** Says why a step has failed, but not when it was a step in a hidden place. */
  private refused(errno: number): number {
    if (errno === -ENOENT) return errno
    const hidden = this.admit()
    if (hidden !== 0) return hidden
    return this.here.isShut && isDirectory(this.here) ? -ENOENT : errno
  }
  private end(): Entry | number {
    const errno = this.admit()
    if (errno !== 0) return errno
    const { here } = this
    // Such a mount can also hide a single file.
    return here.isShut && !isDirectory(here) ? -EACCES : here
  }
}
