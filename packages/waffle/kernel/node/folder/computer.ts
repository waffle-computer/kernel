/**
 * Every call to the computer that a mounted folder needs. Only this file knows `node:fs`, and none of its functions takes a path that
 * a program can choose: a file is named by the descriptor of its directory and one name in it, or by its own descriptor.
 *
 * Linux has `openat` for that, which neither Node nor Bun offers. `/proc/self/fd/N/NAME` is the same: the computer goes on from the
 * directory that the descriptor has, wherever that is by now. Names are byte strings, one character for each byte.
 */
import {
  accessSync,
  type BigIntStats,
  type BigIntStatsFs,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statfsSync,
  statSync,
} from "node:fs"
import * as errnos from "../../../core/control/errno.ts"

/** Names a file and opens nothing: neither its contents nor a device or the other end of a FIFO. Node has no name for it. */
const O_PATH = 0o10000000
const NAME_ONLY = O_PATH | constants.O_NOFOLLOW
const OF_PROCESS = "/proc/self/fd"
const MOUNT_FIELD = "mnt_id:"

export type Seen = Pick<
  BigIntStats,
  | "dev"
  | "ino"
  | "mode"
  | "nlink"
  | "uid"
  | "gid"
  | "size"
  | "blocks"
  | "rdev"
  | "atimeNs"
  | "mtimeNs"
  | "ctimeNs"
>
/** The bits of a mode that say what a file is. */
export const Type = {
  MASK: constants.S_IFMT,
  DIRECTORY: constants.S_IFDIR,
  FILE: constants.S_IFREG,
  LINK: constants.S_IFLNK,
  DEVICE: constants.S_IFCHR,
  DISK: constants.S_IFBLK,
  FIFO: constants.S_IFIFO,
  SOCKET: constants.S_IFSOCK,
} as const
export const typeOf = ({ mode }: Seen): number => Number(mode) & Type.MASK
export const isSame = (one: Seen, other: Seen): boolean =>
  one.ino === other.ino && one.dev === other.dev

/** The room that a file system has, in blocks of `bsize` bytes. */
export type Space = Pick<BigIntStatsFs, "bsize" | "blocks" | "bfree" | "bavail" | "files" | "ffree">
/** What fails answers a negative errno. Tests put themselves between, to pause a call or to change its answer. */
export interface Computer {
  /** The folder that a caller of the runtime names. The only path here. */
  openTop(path: string): number
  open(directory: number, name: string): number
  /** The directory above this one. */
  openAbove(directory: number): number
  /** Opens a file for reading that a descriptor names. The descriptor has to be a regular file's, or this may wait for ever. */
  openData(file: number): number
  /** Names a file that a descriptor names already, for whoever keeps it. */
  openAgain(file: number): number
  look(file: number): Seen | number
  /** The same for a name. A link there is not followed. */
  lookAt(directory: number, name: string): Seen | number
  /** What a link says. */
  textOf(directory: number, name: string): string | number
  /** The number of the mount through which the descriptor was opened. */
  mountOf(file: number): number
  /** Which kind of file system has the file, as in Linux's `magic.h`. */
  systemOf(file: number): bigint | number
  /** The room of that file system. */
  spaceOf(file: number): Space | number
  /** 0 when the user of this process may read, write or run a file, as `bits` of `access` ask. */
  mayUse(file: number, bits: number): number
  /** All names in a directory, but for `.` and `..`. */
  namesIn(file: number): readonly string[] | number
  /** Answers how many bytes it has read. */
  read(file: number, into: Uint8Array, position: number): number
  /** The path that a file has now. Only to tell it: another file can have it when somebody uses it. */
  pathOf(file: number): string | number
  close(file: number): void
  /** Which kind of file system has the names by which all of this finds a descriptor. It has to be Linux's `/proc`. */
  systemOfNames(): bigint | number
  /** What such a name leads to. In the `/proc` of other processes that is another file, or none. */
  lookByName(file: number): Seen | number
}

const codes: Readonly<Record<string, number | undefined>> = errnos
/** Errors that say nothing to a program are `EIO`. */
function errnoOf(error: unknown): number {
  const { code } = error as { readonly code?: string }
  // A name with a zero byte. No file can have one.
  if (code === "ERR_INVALID_ARG_VALUE") return -errnos.ENOENT
  // That is this process's own limit, and no program has reached the one that it knows.
  if (code === "EMFILE") return -errnos.ENFILE
  return -(codes[code ?? ""] ?? errnos.EIO)
}
const magic = (file: number): string => `${OF_PROCESS}/${file}`
const named = (directory: number, name: string): Buffer =>
  Buffer.from(`${magic(directory)}/${name}`, "latin1")
/** What `work` answers, or a negative errno when it throws. */
function tried<Result>(work: () => Result): Result | number {
  try {
    return work()
  } catch (error) {
    return errnoOf(error)
  }
}
const opened = (path: string | Buffer, flags: number): number => tried(() => openSync(path, flags))
const systemAt = (path: string): bigint | number =>
  tried(() => statfsSync(path, { bigint: true }).type)
function mountIn(text: string): number {
  const from = text.indexOf(MOUNT_FIELD)
  return from < 0 ? -errnos.EIO : Number.parseInt(text.slice(from + MOUNT_FIELD.length), 10)
}

export const computer: Computer = {
  openTop: (path) => opened(path, O_PATH | constants.O_DIRECTORY),
  open: (directory, name) => opened(named(directory, name), NAME_ONLY),
  openAbove: (directory) => opened(`${magic(directory)}/..`, NAME_ONLY),
  openData: (file) =>
    opened(magic(file), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY),
  openAgain: (file) => opened(magic(file), O_PATH),
  look: (file) => tried(() => fstatSync(file, { bigint: true })),
  lookAt: (directory, name) => tried(() => lstatSync(named(directory, name), { bigint: true })),
  textOf: (directory, name) => tried(() => readlinkSync(named(directory, name), "latin1")),
  mountOf: (file) => tried(() => mountIn(readFileSync(`/proc/self/fdinfo/${file}`, "utf8"))),
  systemOf: (file) => systemAt(magic(file)),
  spaceOf: (file) => tried(() => statfsSync(magic(file), { bigint: true })),
  mayUse: (file, bits) =>
    tried(() => {
      accessSync(magic(file), bits)
      return 0
    }),
  namesIn: (file) => tried(() => readdirSync(magic(file), "latin1")),
  read(file, into, position) {
    // A program may ask for that, and gets what is behind the end. Neither host takes such a number.
    if (position > Number.MAX_SAFE_INTEGER) return 0
    return tried(() => readSync(file, into, 0, into.length, position))
  },
  pathOf: (file) => tried(() => readlinkSync(magic(file), "latin1")),
  close: closeSync,
  systemOfNames: () => systemAt(OF_PROCESS),
  lookByName: (file) => tried(() => statSync(magic(file), { bigint: true })),
}
