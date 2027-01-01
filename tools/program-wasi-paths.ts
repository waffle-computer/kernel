// The paths of a command outside Waffle. A program with `waffle-process.o` leaves them to the kernel: it
// passes them as they are, with `AT_FDCWD` for the working directory. Node's Preview 1 knows only the
// folders it was given, so this finds the folder for each path. It also follows all links itself, because
// Node drops `..` together with the name before it, also when that name is a link to somewhere else.
import {
  EBUSY,
  EEXIST,
  EFAULT,
  EINVAL,
  EISDIR,
  ELOOP,
  ENOENT,
  ENOMEM,
  ENOTDIR,
  ENOTEMPTY,
  SUCCESS,
} from "../packages/waffle/core/control/errno.ts"
import { memoryViews } from "../packages/waffle/core/memory-views.ts"
import { decodePathBytes } from "../packages/waffle/core/path-bytes.ts"
import { writeCwd } from "../packages/waffle/core/wasi/cwd-writer.ts"
import {
  FT_DIR,
  LOOKUP_SYMLINK_FOLLOW,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
} from "../packages/waffle/core/wasi/preview1-flags.ts"
import {
  dotsOf,
  type Files,
  type Found,
  FT_LINK,
  namesOf,
  type Place,
  ROOT,
  walk,
} from "./program-wasi-links.ts"

const AT_FDCWD = -2
/** Preview 1 hosts number the folders they give a command from here. */
const FIRST_FOLDER_FD = 3
const FD_BYTES = 4
const SIZE_BYTES = 4
const FDSTAT_BYTES = 24
const FDSTAT_INHERITING = 16
const FILESTAT_BYTES = 64
const FILESTAT_FILETYPE = 16
/** The longest text of a link, as in the kernel and on Linux. */
const LINK_BYTES = 4096
/** Where `path_open` has the rights of the new descriptor, and those it passes on. */
const OPEN_RIGHTS = [5, 6] as const

type Argument = number | bigint
export type Preview1Call = (...args: Argument[]) => number
/** What a file is, or a negative errno. */
type TypeOrErrno = number
/** What a slash behind the last name means where it doesn't stand for the directory that the path leads to. */
type Slash = (type: TypeOrErrno) => number
/** Where one path of a call has its directory, its pointer and its length among the arguments. */
type PathPlace = readonly [directory: number, pointer: number, length: number]
interface PathUse {
  readonly at: PathPlace
  /** Whether a link at the end is followed. Without it, the call is about the link. */
  readonly follows?: (args: readonly number[]) => boolean
  /** The error for a link at the end that is not followed. Node opens what it leads to, which may be outside. */
  readonly link?: (args: readonly number[]) => number
  /** Undefined for a call that takes a directory, or what a link to one leads to. */
  readonly slash?: (args: readonly number[]) => Slash | undefined
  /** The path whose type the slash speaks about, when that is another one of the call. */
  readonly slashOf?: number
  /** The errors for a path that ends in `.` or `..`, and so in no name. */
  readonly dots?: Readonly<Record<string, number>>
}
interface Range {
  readonly start: number
  readonly end: number
}
interface PathCall {
  readonly paths: readonly PathUse[]
  /** The other memory that the call reads or writes. */
  readonly uses?: (args: readonly number[]) => readonly Range[]
}

const range = (start = 0, bytes = 0): Range => ({ start: start >>> 0, end: (start >>> 0) + bytes })

const LOOKUP_FLAGS = 1
const OPEN_FLAGS = 4
const byFlag = (args: readonly number[]): boolean =>
  (args[LOOKUP_FLAGS]! & LOOKUP_SYMLINK_FOLLOW) !== 0
const makesFile = (args: readonly number[]): boolean => (args[OPEN_FLAGS]! & O_CREAT) !== 0
/** A file that must not exist yet is not made behind a link either. */
const makesNew = (args: readonly number[]): boolean =>
  makesFile(args) && (args[OPEN_FLAGS]! & O_EXCL) !== 0
function openedLink(args: readonly number[]): number {
  if (makesNew(args)) return EEXIST
  return (args[OPEN_FLAGS]! & O_DIRECTORY) === 0 ? ELOOP : ENOTDIR
}
const errnoOf = (type: TypeOrErrno): number => (type < 0 ? -type : SUCCESS)

/** The call itself knows what to do with a directory, and refuses all else. */
const directoryName = () => () => SUCCESS
const removedFile = () => (type: TypeOrErrno) =>
  errnoOf(type) || (type === FT_DIR ? EISDIR : ENOTDIR)
const newFile = () => (type: TypeOrErrno) => errnoOf(type) || EEXIST
const renamed = () => (type: TypeOrErrno) => errnoOf(type) || (type === FT_DIR ? SUCCESS : ENOTDIR)
const openedFile = (args: readonly number[]) => (makesFile(args) ? () => EISDIR : undefined)
const NOT_RENAMED = { ".": EBUSY, "..": EBUSY }

const PATH_CALLS: Readonly<Record<string, PathCall>> = {
  path_create_directory: { paths: [{ at: [0, 1, 2], slash: directoryName }] },
  path_filestat_get: {
    paths: [{ at: [0, 2, 3], follows: byFlag }],
    uses: (args) => [range(args[4], FILESTAT_BYTES)],
  },
  path_filestat_set_times: { paths: [{ at: [0, 2, 3], follows: byFlag }] },
  path_link: {
    paths: [
      { at: [0, 2, 3], follows: byFlag },
      { at: [4, 5, 6], slash: newFile },
    ],
  },
  path_open: {
    paths: [
      {
        at: [0, 2, 3],
        follows: (args) => byFlag(args) && !makesNew(args),
        link: openedLink,
        slash: openedFile,
      },
    ],
    uses: (args) => [range(args[8], FD_BYTES)],
  },
  path_readlink: {
    paths: [{ at: [0, 1, 2] }],
    uses: (args) => [range(args[3], args[4]! >>> 0), range(args[5], SIZE_BYTES)],
  },
  path_remove_directory: {
    paths: [{ at: [0, 1, 2], slash: directoryName, dots: { ".": EINVAL, "..": ENOTEMPTY } }],
  },
  path_rename: {
    paths: [
      { at: [0, 1, 2], slash: renamed, dots: NOT_RENAMED },
      { at: [3, 4, 5], slash: renamed, slashOf: 0, dots: NOT_RENAMED },
    ],
  },
  path_symlink: {
    paths: [{ at: [2, 3, 4], slash: newFile }],
    uses: (args) => [range(args[0], args[1]! >>> 0)],
  },
  path_unlink_file: { paths: [{ at: [0, 1, 2], slash: removedFile }] },
}

/** Paths are strings of one character per byte here, because a name need not be text. */
const byteText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1")
const bytesOf = (text: string): Buffer => Buffer.from(text, "latin1")

const isPlace = (found: Found | number): found is Found => typeof found !== "number"

/** The first `bytes` bytes of the memory that none of `used` touches. */
function unused(memory: Uint8Array, bytes: number, used: readonly Range[]): number | undefined {
  let at = 0
  for (const { start, end } of used.toSorted((a, b) => a.start - b.start)) {
    if (at + bytes <= start) break
    at = Math.max(at, end)
  }
  return at + bytes <= memory.length ? at : undefined
}

/**
 * Lend a call some of the guest's memory, and put back what was there. The guest is blocked in the
 * call meanwhile, and it has one thread.
 */
function borrow(
  memory: Uint8Array,
  bytes: number,
  used: readonly Range[],
  run: (at: number) => number,
): number {
  const at = unused(memory, bytes, used)
  if (at === undefined) return ENOMEM
  const saved = memory.slice(at, at + bytes)
  try {
    return run(at)
  } finally {
    memory.set(saved, at)
  }
}

/** A folder that the host gives the command, and its descriptor. */
interface Folder {
  readonly names: readonly string[]
  readonly fd: number
}
const isWithin = (names: readonly string[], outer: readonly string[]): boolean =>
  outer.every((name, index) => names[index] === name)

export class StockPaths<Host extends object> {
  readonly host: () => Host
  readonly memory: () => WebAssembly.Memory
  /** Preview 1 calls to use in place of the host's, for guests that leave the directory to the kernel. */
  readonly calls: Readonly<Record<string, Preview1Call>>
  /** The working directory. It may come with links in it, and is followed when somebody first needs it. */
  private cwd: Place | string
  private readonly folders: readonly Folder[]
  private readonly files: Files = {
    typeOf: (place) => this.typeOf(place),
    linkOf: (place) => this.linkOf(place),
  }

  constructor(
    host: () => Host,
    memory: () => WebAssembly.Memory,
    cwd = "/",
    folders: readonly string[] = [],
  ) {
    if (!cwd.startsWith("/") || cwd.includes("\0") || !cwd.isWellFormed())
      throw new Error("Expected an absolute, well-formed guest cwd without NUL bytes")
    this.host = host
    this.memory = memory
    this.cwd = byteText(Buffer.from(cwd))
    this.folders = folders.map((name, index) => ({
      names: namesOf(byteText(Buffer.from(name))),
      fd: FIRST_FOLDER_FD + index,
    }))
    const calls: Record<string, Preview1Call> = {
      fd_fdstat_get: (fd, output) => this.fdstat(Number(fd), Number(output)),
    }
    for (const [name, places] of Object.entries(PATH_CALLS))
      calls[name] = (...args) => this.call(name, places, args)
    this.calls = calls
  }

  chdir(pointer: number, length: number): number {
    const path = this.read(pointer, length)
    if (path === undefined) return EFAULT
    // An empty path stays one, and any other has to lead to a directory.
    const found = this.walkFrom(this.here(), path && `${path}/`)
    if (!isPlace(found)) return found
    this.cwd = found
    return SUCCESS
  }

  getcwd(buffer: number, capacity: number, used: number): number {
    const name = () => decodePathBytes(bytesOf(`/${this.here().names.join("/")}`))
    return writeCwd(memoryViews(this.memory()), name, buffer, capacity, used)
  }

  private walkFrom(start: Place, path: string): Found | number {
    return walk(this.files, start, path, { follow: true, slashFollows: true })
  }

  private here(): Place {
    if (typeof this.cwd !== "string") return this.cwd
    const found = this.walkFrom(ROOT, `${this.cwd}/`)
    // The command may start in a folder that isn't there. Its calls say so.
    this.cwd = isPlace(found) ? found : { names: namesOf(this.cwd) }
    return this.cwd
  }

  /** The working directory goes along when it is renamed, or one above it. Where a descriptor leads isn't known here. */
  private moveHere(from: Place, to: Place): void {
    const { names } = this.here()
    if (from.fd !== undefined || to.fd !== undefined || !isWithin(names, from.names)) return
    this.cwd = { names: to.names.concat(names.slice(from.names.length)) }
  }

  /**
   * `access` asks for the rights of the working directory, also for an absolute path. That directory may be in no folder,
   * and Node gives all of them the same rights.
   */
  private fdstat(fd: number, output: number): number {
    const from = fd === AT_FDCWD ? (this.find(this.here())?.fd ?? FIRST_FOLDER_FD) : fd
    return this.ask("fd_fdstat_get", [from, output])
  }

  private bytes(): Uint8Array {
    return memoryViews(this.memory()).bytes()
  }

  private ask(name: string, args: readonly Argument[]): number {
    const host = this.host()
    return (Reflect.get(host, name) as Preview1Call).apply(host, args as Argument[])
  }

  private read(pointer: number, length: number): string | undefined {
    const { start, end } = range(pointer, length >>> 0)
    const memory = this.bytes()
    return end <= memory.length ? byteText(memory.subarray(start, end)) : undefined
  }

  /**
   * A program with `waffle-process.o` asks an open for every right a file can have, and the kernel gives
   * what the directory allows. Node refuses to give more than the directory passes on.
   */
  private limitRights(args: Argument[], used: readonly Range[]): void {
    borrow(this.bytes(), FDSTAT_BYTES, used, (at) => {
      const status = this.ask("fd_fdstat_get", [args[0]!, at])
      if (status !== SUCCESS) return status
      const passedOn = memoryViews(this.memory())
        .view()
        .getBigUint64(at + FDSTAT_INHERITING, true)
      for (const place of OPEN_RIGHTS) args[place] = BigInt(args[place]!) & passedOn
      return SUCCESS
    })
  }

  /** The deepest folder that a place is in, and what is left of its names there. */
  private find({ fd, names }: Place): { readonly fd: number; readonly rest: string } | undefined {
    if (fd !== undefined) return { fd, rest: names.join("/") || "." }
    const inside = this.folders.filter((folder) => isWithin(names, folder.names))
    // Of two folders with one name the later one counts, as in libc.
    const found = inside.toSorted((a, b) => b.names.length - a.names.length || b.fd - a.fd)[0]
    if (!found) return undefined
    return { fd: found.fd, rest: names.slice(found.names.length).join("/") || "." }
  }

  /** Asks the host about a place, with `room` bytes of memory for the answer. */
  private askAbout(
    place: Place,
    room: number,
    run: (fd: number, name: number, length: number, answer: number) => number,
  ): number {
    const found = this.find(place)
    if (!found) return ENOENT
    const name = bytesOf(found.rest)
    return borrow(this.bytes(), room + name.length, [], (answer) => {
      this.bytes().set(name, answer + room)
      return run(found.fd, answer + room, name.length, answer)
    })
  }

  private typeOf(place: Place): number {
    const { fd, names } = place
    // A folder is there together with all that is above it.
    if (fd === undefined && this.folders.some((folder) => isWithin(folder.names, names)))
      return FT_DIR
    let type = FT_DIR
    const errno = this.askAbout(place, FILESTAT_BYTES, (from, name, length, answer) => {
      const status = this.ask("path_filestat_get", [from, 0, name, length, answer])
      type = this.bytes()[answer + FILESTAT_FILETYPE]!
      return status
    })
    return errno === SUCCESS ? type : -errno
  }

  private linkOf(place: Place): string | number {
    let text = ""
    const errno = this.askAbout(place, SIZE_BYTES + LINK_BYTES, (from, name, length, used) => {
      const buffer = used + SIZE_BYTES
      const status = this.ask("path_readlink", [from, name, length, buffer, LINK_BYTES, used])
      if (status !== SUCCESS) return status
      const bytes = memoryViews(this.memory()).view().getUint32(used, true)
      text = byteText(this.bytes().subarray(buffer, buffer + bytes))
      return SUCCESS
    })
    return errno === SUCCESS ? text : -errno
  }

  /** Where one path of a call leads to, or an errno. */
  private follow(use: PathUse, given: readonly Argument[], numbers: readonly number[]) {
    const [directory, pointer, length] = use.at
    const path = this.read(Number(given[pointer]), Number(given[length]))
    if (path === undefined) return EFAULT
    const fd = numbers[directory]!
    const follow = use.follows?.(numbers) ?? false
    const found = walk(this.files, fd === AT_FDCWD ? this.here() : { fd, names: [] }, path, {
      follow,
      slashFollows: use.slash?.(numbers) === undefined,
    })
    if (!isPlace(found)) return found
    if (use.link && !follow && this.typeOf(found) === FT_LINK) return use.link(numbers)
    const dots = dotsOf(path)
    return (dots !== undefined && use.dots?.[dots]) || found
  }

  /** What a slash behind a name says against the call. */
  private refusedSlash(
    uses: readonly PathUse[],
    found: readonly Found[],
    numbers: readonly number[],
  ): number {
    for (const [index, { slash, slashOf = index }] of uses.entries()) {
      if (!found[index]!.hasSlash) continue
      const errno = slash?.(numbers)?.(this.typeOf(found[slashOf]!)) ?? SUCCESS
      if (errno !== SUCCESS) return errno
    }
    return SUCCESS
  }

  private call(name: string, { paths, uses }: PathCall, given: readonly Argument[]): number {
    const numbers = given.map(Number)
    const found: Found[] = []
    for (const use of paths) {
      const one = this.follow(use, given, numbers)
      if (!isPlace(one)) return one
      found.push(one)
    }
    const refused = this.refusedSlash(paths, found, numbers)
    if (refused !== SUCCESS) return refused
    const args = given.slice()
    // No link is left that somebody should follow.
    if (paths[0]!.follows) args[LOOKUP_FLAGS] = numbers[LOOKUP_FLAGS]! & ~LOOKUP_SYMLINK_FOLLOW
    const names: Buffer[] = []
    for (const [index, { at }] of paths.entries()) {
      const place = this.find(found[index]!)
      if (!place) return ENOENT
      args[at[0]] = place.fd
      names.push(bytesOf(place.rest))
    }
    const used = paths
      .map(({ at }) => range(numbers[at[1]], numbers[at[2]]! >>> 0))
      .concat(uses?.(numbers) ?? [])
    if (name === "path_open") this.limitRights(args, used)
    // It has to be followed while its names still lead there.
    if (name === "path_rename") this.here()
    const all = Buffer.concat(names)
    const errno = borrow(this.bytes(), all.length, used, (start) => {
      this.bytes().set(all, start)
      let place = start
      for (const [index, { at }] of paths.entries()) {
        args[at[1]] = place
        args[at[2]] = names[index]!.length
        place += names[index]!.length
      }
      return this.ask(name, args)
    })
    if (name === "path_rename" && errno === SUCCESS) this.moveHere(found[0]!, found[1]!)
    return errno
  }
}
