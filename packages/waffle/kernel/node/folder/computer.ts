/**
 * Every call to the computer that a mounted folder needs. Only this file knows `node:fs`, and none of its functions takes a path that
 * a program can choose: a file is named by the descriptor of its directory and one name in it, or by its own descriptor. The name is
 * never `..`, and only what makes, removes or moves a name may have a slash behind it. Linux follows no link there.
 *
 * Linux has `openat` for that, which neither Node nor Bun offers. `/proc/self/fd/N/NAME` is the same: the computer goes on from the
 * directory that the descriptor has, wherever that is by now. Names are byte strings, one character for each byte.
 */
import {
  accessSync,
  type BigIntStats,
  type BigIntStatsFs,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmdirSync,
  statfsSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "node:fs"
import { constants as system } from "node:os"
import * as errnos from "../../../core/control/errno.ts"
import { TIME_NOW } from "../../../store/time.ts"

/** Names a file and opens nothing: neither its contents nor a device or the other end of a FIFO. Node has no name for it. */
const O_PATH = 0o10000000
const NAME_ONLY = O_PATH | constants.O_NOFOLLOW
const OF_PROCESS = "/proc/self/fd"
const MOUNT_FIELD = "mnt_id:"
/** The first line has the name of the process, which can be anything. */
const MASK_FIELD = "\nUmask:"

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

/** What somebody opens a file for, as flags of `open`. */
export const For = {
  READING: constants.O_RDONLY,
  WRITING: constants.O_WRONLY,
  BOTH: constants.O_RDWR,
  /** Whatever is written goes to the end, whoever else writes. */
  APPENDING: constants.O_APPEND,
  /** A write is over when the contents are on the disk, or also all else that is known of the file. */
  SAVING_CONTENTS: constants.O_DSYNC,
  SAVING: constants.O_SYNC,
  EMPTYING: constants.O_TRUNC,
} as const
/** Nobody waits for the other end of a FIFO, and no terminal becomes the one of this process. */
const AT_ONCE = constants.O_NONBLOCK | constants.O_NOCTTY
/** A link that somebody has put there is something that exists. */
const NEW = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
/** The position of a write through a descriptor that is `For.APPENDING`. */
export const AT_END = null

/** The room that a file system has, in blocks of `bsize` bytes. */
export type Space = Pick<BigIntStatsFs, "bsize" | "blocks" | "bfree" | "bavail" | "files" | "ffree">
/** What fails answers a negative errno. Tests put themselves between, to pause a call or to change its answer. */
export interface Computer {
  /** The folder that a caller of the runtime names. The only path here. */
  openTop(path: string): number
  open(directory: number, name: string): number
  /** The directory above this one. */
  openAbove(directory: number): number
  /** Opens a file that a descriptor names, for what the flags of `For` say. It has to be a regular file's, or a device may act. */
  openData(file: number, flags: number): number
  /** Makes a file and opens it. `EEXIST` when there is anything of that name. The user's own mask may take bits away from the mode. */
  create(directory: number, name: string, flags: number, mode: number): number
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
  /** Answers how many bytes it has written. */
  write(file: number, from: Uint8Array, position: number | typeof AT_END): number
  /** Makes a file so long. */
  cut(file: number, size: number): number
  /** Waits until the contents are on the disk. */
  save(file: number): number
  setMode(file: number, mode: number): number
  /** The bits that are taken from the mode of all that this process makes. */
  mask(): number
  /** Nanoseconds or `TIME_NOW` for each date independently. Given dates are exact only to about a quarter of a microsecond. */
  setTimes(file: number, atimeNs: bigint, mtimeNs: bigint): number
  mkdir(directory: number, name: string, mode: number): number
  rmdir(directory: number, name: string): number
  unlink(directory: number, name: string): number
  symlink(text: string, directory: number, name: string): number
  /** A second name for a file. A link is not followed, so it gets one itself. */
  link(from: number, name: string, to: number, newName: string): number
  rename(from: number, name: string, to: number, newName: string): number
  /** The path that a file has now. Only to tell it: another file can have it when somebody uses it. */
  pathOf(file: number): string | number
  /**
   * 0, or a negative errno when something that was written before is lost. The descriptor is gone all the same, as Linux has it. Bun never
   * says so.
   */
  close(file: number): number
  /** Which kind of file system has the names by which all of this finds a descriptor. It has to be Linux's `/proc`. */
  systemOfNames(): bigint | number
  /** What such a name leads to. In the `/proc` of other processes that is another file, or none. */
  lookByName(file: number): Seen | number
}

const codes: Readonly<Record<string, number | undefined>> = errnos
/** Errors that say nothing to a program are `EIO`. */
function errnoOf(error: unknown): number {
  const { code, errno } = error as { readonly code?: string; readonly errno?: number }
  // Node has no name for it.
  if (errno === -system.errno.EDQUOT) return -errnos.EDQUOT
  // A name with a zero byte. No file can have one.
  if (code === "ERR_INVALID_ARG_VALUE") return -errnos.ENOENT
  // No file is so long, or has such a place.
  if (code === "ERR_OUT_OF_RANGE") return -errnos.EFBIG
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
/** 0, or a negative errno. */
const done = (work: () => void): number =>
  tried(() => {
    work()
    return 0
  })
/** What a file system says that has lost something. */
const LOST: ReadonlySet<number> = new Set([-errnos.EIO, -errnos.ENOSPC, -errnos.EDQUOT])
/**
 * Everything else is `EIO`. After an `EINTR` a program could close the number once more, and that can be another file by then.
 */
function closed(file: number): number {
  const result = done(() => closeSync(file))
  return result === 0 || LOST.has(result) ? result : -errnos.EIO
}
const NS_PER_SECOND = 1e9
/**
 * Let Linux stamp the file on the same clock as creation. Converting even its own ctime to double seconds can reverse two changes
 * in one tick. Bun passes a negative number as UTIME_NOW. Node 26 substitutes Date.now() for that, but passes the numeric string
 * through to libuv, where infinity is UV_FS_UTIME_NOW. Node rejects a numeric infinity.
 */
const HOST_NOW = process.versions.bun ? -1 : String(Infinity)
/** Keep explicit dates as text so that a date before 1970 stays negative. */
const secondsOf = (ns: bigint): string | number =>
  ns === TIME_NOW ? HOST_NOW : String(Number(ns) / NS_PER_SECOND)
const opened = (path: string | Buffer, flags: number): number => tried(() => openSync(path, flags))
const systemAt = (path: string): bigint | number =>
  tried(() => statfsSync(path, { bigint: true }).type)
/** What the computer says behind the name of a field. */
function numberIn(text: string, field: string, base: number): number {
  const from = text.indexOf(field)
  return from < 0 ? -errnos.EIO : Number.parseInt(text.slice(from + field.length), base)
}

export const computer: Computer = {
  openTop: (path) => opened(path, O_PATH | constants.O_DIRECTORY),
  open: (directory, name) => opened(named(directory, name), NAME_ONLY),
  openAbove: (directory) => opened(`${magic(directory)}/..`, NAME_ONLY),
  openData: (file, flags) => opened(magic(file), flags | AT_ONCE),
  create: (directory, name, flags, mode) =>
    tried(() => openSync(named(directory, name), flags | NEW | AT_ONCE, mode)),
  openAgain: (file) => opened(magic(file), O_PATH),
  look: (file) => tried(() => fstatSync(file, { bigint: true })),
  lookAt: (directory, name) => tried(() => lstatSync(named(directory, name), { bigint: true })),
  textOf: (directory, name) => tried(() => readlinkSync(named(directory, name), "latin1")),
  mountOf: (file) =>
    tried(() => numberIn(readFileSync(`/proc/self/fdinfo/${file}`, "utf8"), MOUNT_FIELD, 10)),
  systemOf: (file) => systemAt(magic(file)),
  spaceOf: (file) => tried(() => statfsSync(magic(file), { bigint: true })),
  mayUse: (file, bits) => done(() => accessSync(magic(file), bits)),
  namesIn: (file) => tried(() => readdirSync(magic(file), "latin1")),
  read(file, into, position) {
    // A program may ask for that, and gets what is behind the end. Neither host takes such a number.
    if (position > Number.MAX_SAFE_INTEGER) return 0
    return tried(() => readSync(file, into, 0, into.length, position))
  },
  write(file, from, position) {
    // For both hosts such a number means the descriptor's own position, and that is the start of the file.
    if (position !== AT_END && position > Number.MAX_SAFE_INTEGER) return -errnos.EFBIG
    return tried(() => writeSync(file, from, 0, from.length, position))
  },
  cut(file, size) {
    // Both hosts take that for 0, and the file would be empty.
    if (size < 0) return -errnos.EINVAL
    return done(() => ftruncateSync(file, size))
  },
  save: (file) => done(() => fsyncSync(file)),
  setMode: (file, mode) => done(() => chmodSync(magic(file), mode)),
  // `process.umask()` sets it to 0 for a moment, and another thread may make a file just then.
  mask: () => tried(() => numberIn(readFileSync("/proc/self/status", "utf8"), MASK_FIELD, 8)),
  setTimes: (file, atimeNs, mtimeNs) =>
    done(() => utimesSync(magic(file), secondsOf(atimeNs), secondsOf(mtimeNs))),
  mkdir: (directory, name, mode) => done(() => mkdirSync(named(directory, name), { mode })),
  rmdir: (directory, name) => done(() => rmdirSync(named(directory, name))),
  unlink: (directory, name) => done(() => unlinkSync(named(directory, name))),
  symlink: (text, directory, name) =>
    done(() => symlinkSync(Buffer.from(text, "latin1"), named(directory, name))),
  link: (from, name, to, newName) => done(() => linkSync(named(from, name), named(to, newName))),
  rename: (from, name, to, newName) =>
    done(() => renameSync(named(from, name), named(to, newName))),
  pathOf: (file) => tried(() => readlinkSync(magic(file), "latin1")),
  close: closed,
  systemOfNames: () => systemAt(OF_PROCESS),
  lookByName: (file) => tried(() => statSync(magic(file), { bigint: true })),
}
