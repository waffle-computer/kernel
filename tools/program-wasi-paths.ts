// The working directory of a command outside Waffle. A program with `waffle-process.o` leaves its
// paths to the kernel: it passes them as they are, with `AT_FDCWD` for the directory. Node's Preview 1
// knows only the folders it was given, so this finds the folder for each path, as libc does itself in a
// program without that object.
import { posix } from "node:path"
import { EFAULT, ENOENT, ENOMEM, ENOTDIR, SUCCESS } from "../packages/waffle/core/control/errno.ts"
import { memoryViews } from "../packages/waffle/core/memory-views.ts"
import { decodePathBytes } from "../packages/waffle/core/path-bytes.ts"
import { writeCwd } from "../packages/waffle/core/wasi/cwd-writer.ts"
import { LOOKUP_SYMLINK_FOLLOW } from "../packages/waffle/core/wasi/preview1-flags.ts"

const AT_FDCWD = -2
/** Preview 1 hosts number the folders they give a command from here. */
const FIRST_FOLDER_FD = 3
const FD_BYTES = 4
const SIZE_BYTES = 4
const FDSTAT_BYTES = 24
const FDSTAT_INHERITING = 16
const FILESTAT_BYTES = 64
const FILESTAT_FILETYPE = 16
const FILETYPE_DIRECTORY = 3
/** Where `path_open` has the rights of the new descriptor, and those it passes on. */
const OPEN_RIGHTS = [5, 6] as const

type Argument = number | bigint
export type Preview1Call = (...args: Argument[]) => number
/** Where one path of a call has its directory, its pointer and its length among the arguments. */
type PathPlace = readonly [directory: number, pointer: number, length: number]
interface Range {
  readonly start: number
  readonly end: number
}
interface PathCall {
  readonly paths: readonly PathPlace[]
  /** The other memory that the call reads or writes. */
  readonly uses?: (args: readonly number[]) => readonly Range[]
}

const range = (start = 0, bytes = 0): Range => ({ start: start >>> 0, end: (start >>> 0) + bytes })

const PATH_CALLS: Readonly<Record<string, PathCall>> = {
  path_create_directory: { paths: [[0, 1, 2]] },
  path_filestat_get: { paths: [[0, 2, 3]], uses: (args) => [range(args[4], FILESTAT_BYTES)] },
  path_filestat_set_times: { paths: [[0, 2, 3]] },
  path_link: {
    paths: [
      [0, 2, 3],
      [4, 5, 6],
    ],
  },
  path_open: { paths: [[0, 2, 3]], uses: (args) => [range(args[8], FD_BYTES)] },
  path_readlink: {
    paths: [[0, 1, 2]],
    uses: (args) => [range(args[3], args[4]! >>> 0), range(args[5], SIZE_BYTES)],
  },
  path_remove_directory: { paths: [[0, 1, 2]] },
  path_rename: {
    paths: [
      [0, 1, 2],
      [3, 4, 5],
    ],
  },
  path_symlink: { paths: [[2, 3, 4]], uses: (args) => [range(args[0], args[1]! >>> 0)] },
  path_unlink_file: { paths: [[0, 1, 2]] },
}

/** Paths are strings of one character per byte here, because a name need not be text. */
const byteText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1")
const bytesOf = (text: string): Buffer => Buffer.from(text, "latin1")

/** As libc compares names: `/`, `.` and `./` in front mean nothing. */
function withoutStart(name: string): string {
  const rest = name.replace(/^(?:\/|\.\/)+/, "")
  return rest === "." ? "" : rest
}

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

export class StockPaths<Host extends object> {
  readonly host: () => Host
  readonly memory: () => WebAssembly.Memory
  /** Preview 1 calls to use in place of the host's, for guests that leave the directory to the kernel. */
  readonly calls: Readonly<Record<string, Preview1Call>>
  /** A byte string, like all paths here. */
  private cwd: string
  /** The names of the folders the host gives the command, in the order of their descriptors. */
  private readonly folders: readonly string[]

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
    this.folders = folders.map((name) =>
      withoutStart(byteText(Buffer.from(name))).replace(/\/+$/, ""),
    )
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
    const used = [range(pointer, length >>> 0)]
    const status = borrow(this.bytes(), FILESTAT_BYTES, used, (at) => {
      const found = this.calls.path_filestat_get!(
        AT_FDCWD,
        LOOKUP_SYMLINK_FOLLOW,
        pointer,
        length,
        at,
      )
      if (found !== SUCCESS) return found
      return this.bytes()[at + FILESTAT_FILETYPE] === FILETYPE_DIRECTORY ? SUCCESS : ENOTDIR
    })
    if (status === SUCCESS) this.cwd = posix.resolve(this.cwd, path)
    return status
  }

  getcwd(buffer: number, capacity: number, used: number): number {
    const name = () => decodePathBytes(bytesOf(this.cwd))
    return writeCwd(memoryViews(this.memory()), name, buffer, capacity, used)
  }

  /** `access` asks for the rights of the directory that a path starts from. */
  private fdstat(fd: number, output: number): number {
    const from = fd === AT_FDCWD ? this.find(".")?.fd : fd
    return from === undefined ? ENOENT : this.ask("fd_fdstat_get", [from, output])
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

  /** The deepest folder that a path is in, and what is left of the path there. */
  private find(path: string): { readonly fd: number; readonly rest: string } | undefined {
    if (path === "") return undefined
    const name = withoutStart(path.startsWith("/") ? path : `${this.cwd}/${path}`)
    const inside = this.folders
      .map((folder, index) => ({ folder, fd: FIRST_FOLDER_FD + index }))
      .filter(({ folder }) => folder === "" || `${name}/`.startsWith(`${folder}/`))
    // Of two folders with one name the later one counts, as in libc.
    const found = inside.toSorted((a, b) => b.folder.length - a.folder.length || b.fd - a.fd)[0]
    if (!found) return undefined
    return { fd: found.fd, rest: name.slice(found.folder.length).replace(/^\/+/, "") || "." }
  }

  private call(name: string, { paths, uses }: PathCall, given: readonly Argument[]): number {
    const moved = paths.filter(([directory]) => given[directory] === AT_FDCWD)
    const args = given.slice()
    const names: Buffer[] = []
    for (const [directory, pointer, length] of moved) {
      const path = this.read(Number(given[pointer]), Number(given[length]))
      if (path === undefined) return EFAULT
      const found = this.find(path)
      if (!found) return ENOENT
      args[directory] = found.fd
      names.push(bytesOf(found.rest))
    }
    const numbers = given.map(Number)
    const used = paths
      .map(([, pointer, length]) => range(numbers[pointer], numbers[length]! >>> 0))
      .concat(uses?.(numbers) ?? [])
    if (name === "path_open") this.limitRights(args, used)
    if (moved.length === 0) return this.ask(name, args)
    const all = Buffer.concat(names)
    return borrow(this.bytes(), all.length, used, (start) => {
      this.bytes().set(all, start)
      let at = start
      for (const [index, [, pointer, length]] of moved.entries()) {
        args[pointer] = at
        args[length] = names[index]!.length
        at += names[index]!.length
      }
      return this.ask(name, args)
    })
  }
}
