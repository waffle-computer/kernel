/** What system calls of Linux write, in the form that programs of Waffle get. */
import { STAT_BYTES } from "../../../../kernel/abi/file-calls.ts"
import { type Call, NotOnLinux } from "./call.ts"
import { Stat, Sys } from "./numbers.ts"

const NS_PER_S = 1_000_000_000n
/** Type numbers of WASI, by those of Linux in the upper bits of a mode. */
const FIFO = 1
const TYPES: Readonly<Record<number, number>> = {
  [FIFO]: 1,
  2: 2,
  4: 3,
  6: 1,
  8: 4,
  10: 7,
  12: 6,
}
const UNKNOWN = 0

/** A result of `stat` as programs of Waffle get it. */
export function writeStat(call: Call, out: number, stat: DataView, room?: number): 0 {
  const isExtended = room !== undefined
  if (isExtended && room < STAT_BYTES) throw new NotOnLinux("a short `struct stat`")
  const bytes = new Uint8Array(isExtended ? STAT_BYTES : 64)
  const view = new DataView(bytes.buffer)
  const mode = stat.getUint32(Stat.MODE, true)
  const long = (at: number, from: number): void =>
    view.setBigUint64(at, stat.getBigUint64(from, true), true)
  long(0, Stat.DEV)
  long(8, Stat.INO)
  view.setBigUint64(16, BigInt(TYPES[mode >>> 12] ?? 0), true)
  long(24, Stat.NLINK)
  long(32, Stat.SIZE)
  for (const [at, from] of [
    [40, Stat.ATIME],
    [48, Stat.MTIME],
    [56, Stat.CTIME],
  ] as const)
    view.setBigInt64(at, timeIn(stat, from), true)
  if (isExtended) {
    view.setUint32(68, mode & 0o7777, true)
    view.setUint32(72, stat.getUint32(Stat.UID, true), true)
    view.setUint32(76, stat.getUint32(Stat.GID, true), true)
    long(80, Stat.BLOCKS)
    long(88, Stat.RDEV)
  }
  call.write(out, bytes)
  return 0
}
/** Seconds and nanoseconds as one number. */
export const timeIn = (view: DataView, at: number): bigint =>
  view.getBigInt64(at, true) * NS_PER_S + view.getBigInt64(at + 8, true)

/** The entries behind `cookie`, as many as there is room for. The last one may be cut off. */
export function readdir(
  call: Call,
  fd: number,
  out: number,
  room: number,
  cookie: number,
  used: number,
): 0 {
  call.sys(Sys.LSEEK, fd, cookie, 0)
  const BATCH = 32768
  const parts: Uint8Array[] = []
  let length = 0
  while (length < room) {
    let count = 0
    const bytes = call.told(BATCH, (at) => (count = call.sys(Sys.GETDENTS, fd, at, BATCH)))
    if (count === 0) break
    for (const entry of entriesIn(bytes.subarray(0, count))) {
      parts.push(entry)
      length += entry.length
    }
  }
  const all = new Uint8Array(length)
  parts.reduce((place, part) => (all.set(part, place), place + part.length), 0)
  call.write(out, all.subarray(0, room))
  call.word(used, Math.min(length, room))
  return 0
}
const DIRENT = { INO: 0, OFF: 8, RECLEN: 16, TYPE: 18, NAME: 19 } as const
export function* namesIn(
  bytes: Uint8Array,
): Generator<{ ino: bigint; off: bigint; type: number; name: Uint8Array }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  for (let at = 0; at < bytes.length; at += view.getUint16(at + DIRENT.RECLEN, true)) {
    const from = at + DIRENT.NAME
    yield {
      ino: view.getBigUint64(at + DIRENT.INO, true),
      off: view.getBigInt64(at + DIRENT.OFF, true),
      type: view.getUint8(at + DIRENT.TYPE),
      name: bytes.slice(from, bytes.indexOf(0, from)),
    }
  }
}
function entriesIn(bytes: Uint8Array): Uint8Array[] {
  return Array.from(namesIn(bytes), ({ ino, off, type, name }) => {
    const entry = new Uint8Array(24 + name.length)
    const to = new DataView(entry.buffer)
    to.setBigInt64(0, off, true)
    to.setBigUint64(8, ino, true)
    to.setUint32(16, name.length, true)
    // Preview 1 has no number for a FIFO, so its entry doesn't say what it is.
    to.setUint8(20, type === FIFO ? UNKNOWN : (TYPES[type] ?? UNKNOWN))
    entry.set(name, 24)
    return entry
  })
}
