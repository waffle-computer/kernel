/** What a call has answered and written into the memory of its program, in words. */
import * as errnos from "../../../../core/control/errno.ts"
import { failureOf } from "../../../../kernel/lane/shapes.ts"
import { STAT_BYTES } from "../../core.ts"
import { type Answer, BUFFER, importOf, type Program, type Room, UNTOUCHED } from "../program.ts"
import { bytesIn, shortened } from "./bytes.ts"

/** What a result can say of a file. */
interface Files {
  /** `dev` as `stat` tells it. Files in different places can have one number. */
  pathOfNumber: (number: number, dev?: number) => string | undefined
  momentOf: (time: bigint) => string
}
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const LONG_BYTES = BigInt64Array.BYTES_PER_ELEMENT
/** Up to so many words are told as numbers. */
const FEW_WORDS = 16
/** The kernel's list has no name for it. */
export const EXDEV = 75
const NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries({ ...errnos, EXDEV })
    .filter(([name]) => name !== "SUCCESS")
    .map(([name, number]) => [number as number, name]),
)
export const errnoName = (errno: number): string => NAMES.get(errno) ?? `errno ${errno}`

/** It answers nothing. */
const LEAVES = "thread_exit"
/** The number of the mistake that an import has answered, or 0. */
export function mistakeOf(name: string, answer: Answer): number {
  if (typeof answer !== "number" || name.startsWith("__") || name === LEAVES) return 0
  return Math.max(failureOf(importOf(name).full, 1) < 0 ? -answer : answer, 0)
}
/** What an import has answered: a mistake by its name. */
export function answerOf(name: string, answer: Answer): string {
  const mistake = mistakeOf(name, answer)
  return mistake > 0 ? errnoName(mistake) : String(answer)
}

/** Where a result of `stat` has what. The words in between are always 0. */
const FILESTAT = {
  long: [
    ["dev", 0],
    ["type", 16],
    ["names", 24],
    ["size", 32],
  ],
  times: [
    ["read", 40],
    ["written", 48],
    ["changed", 56],
  ],
  INO: 8,
  BYTES: 64,
} as const
/** Which of the others mean something is in the first of these words. */
const EXTENDED = [
  ["says", 64],
  ["mode", 68],
  ["uid", 72],
  ["gid", 76],
] as const
const EXTENDED_LONG = [
  ["blocks", 80],
  ["device", 88],
] as const
function statIn(bytes: Uint8Array, files: Files): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const [dev, number] = [0, FILESTAT.INO].map((at) => Number(view.getBigUint64(at, true)))
  const parts = [`of ${files.pathOfNumber(number!, dev) ?? `file ${number} without a name`}`]
  for (const [name, at] of FILESTAT.long) parts.push(`${name} ${view.getBigUint64(at, true)}`)
  for (const [name, at] of FILESTAT.times)
    parts.push(`${name} ${files.momentOf(view.getBigInt64(at, true))}`)
  if (bytes.length > FILESTAT.BYTES) {
    for (const [name, at] of EXTENDED) {
      const value = view.getUint32(at, true)
      parts.push(`${name} ${name === "mode" ? `0${value.toString(8)}` : value}`)
    }
    for (const [name, at] of EXTENDED_LONG) parts.push(`${name} ${view.getBigUint64(at, true)}`)
  }
  return parts.join(", ")
}
const STATFS_BYTES = 88
/** Where a result of `statfs` has what. All of its other bytes are always 0. */
const STATFS = {
  words: [
    ["of blocks of", 4],
    ["names up to", 56],
    ["pieces of", 60],
    ["flags", 64],
  ],
  long: [
    ["blocks", 8],
    ["free", 16],
    ["of them for programs", 24],
    ["files", 32],
    ["free files", 40],
  ],
} as const
function roomIn(bytes: Uint8Array): string {
  const view = new DataView(bytes.slice().buffer)
  const parts = [`kind 0x${view.getUint32(0, true).toString(16)}`]
  view.setUint32(0, 0)
  for (const [name, at] of STATFS.words) {
    parts.push(`${name} ${view.getUint32(at, true)}`)
    view.setUint32(at, 0)
  }
  for (const [name, at] of STATFS.long) {
    parts.push(`${name} ${view.getBigUint64(at, true)}`)
    view.setBigUint64(at, 0n)
  }
  const others = new Uint8Array(view.buffer)
  return parts.concat(others.some((byte) => byte !== 0) ? bytesIn(others) : []).join(", ")
}
/** An entry of a directory: the place behind it, the number of the file, the length of the name and the type. */
const ENTRY = { INO: 8, NAME_BYTES: 16, TYPE: 20, BYTES: 24 } as const
/** The number of a file that no name leads to tells which one it is. */
const fileOf = (files: Files, number: number): string =>
  files.pathOfNumber(number) ?? `file ${number}`
/** An entry that was cut off: its whole fields, and the bytes behind them. */
function partIn(bytes: Uint8Array, files: Files): string {
  const { byteOffset, length } = bytes
  const view = new DataView(bytes.buffer, byteOffset, length)
  const fields: readonly (readonly [number, () => string])[] = [
    [ENTRY.INO, () => `place ${view.getBigUint64(0, true)}`],
    [ENTRY.NAME_BYTES, () => fileOf(files, Number(view.getBigUint64(ENTRY.INO, true)))],
    [ENTRY.TYPE, () => `a name of ${view.getUint32(ENTRY.NAME_BYTES, true)}`],
    [ENTRY.BYTES, () => `type ${view.getUint32(ENTRY.TYPE, true)}`],
  ]
  const whole = fields.filter(([end]) => end <= length)
  const rest = bytes.subarray(whole.at(-1)?.[0] ?? 0)
  const parts = whole.map(([, tell]) => tell()).concat(rest.length === 0 ? [] : bytesIn(rest))
  return `${length} bytes more: ${parts.join(" ")}`
}
const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/"))
/** The whole entries, and what there is of one that was cut off. */
function entriesIn(bytes: Uint8Array, files: Files): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const parts: string[] = []
  let folder: string | undefined
  let at = 0
  while (at + ENTRY.BYTES <= bytes.length) {
    const name = at + ENTRY.BYTES
    const end = name + view.getUint32(at + ENTRY.NAME_BYTES, true)
    if (end > bytes.length) break
    const path = fileOf(files, Number(view.getBigUint64(at + ENTRY.INO, true)))
    const text = String.fromCharCode(...bytes.subarray(name, end))
    const [place, type] = [view.getBigUint64(at, true), view.getUint32(at + ENTRY.TYPE, true)]
    // All of them are in one directory, so one from elsewhere is told as a whole.
    const isUsual = path.endsWith(`/${text}`) && (folder ??= folderOf(path)) === folderOf(path)
    parts.push(`${place} ${text}${isUsual ? "" : ` = ${path}`} (${type})`)
    at = end
  }
  if (at < bytes.length) parts.push(partIn(bytes.subarray(at), files))
  return shortened(parts.join(", ")) || "nothing"
}

type Decoder = (bytes: Uint8Array, files: Files) => string
/** Of the first result of these calls. */
const DECODERS: Readonly<Record<string, Decoder>> = {
  path_filestat_ext: statIn,
  fd_filestat_ext: statIn,
  path_filestat_get: statIn,
  fd_filestat_get: statIn,
  fd_readdir: entriesIn,
  path_statfs: roomIn,
  fd_statfs: roomIn,
}
const LEAST: Readonly<Record<string, number>> = {
  path_filestat_ext: STAT_BYTES,
  fd_filestat_ext: STAT_BYTES,
  path_statfs: STATFS_BYTES,
  fd_statfs: STATFS_BYTES,
}
/** What is behind the last byte that somebody has written isn't told. */
function writtenOf(bytes: Uint8Array): Uint8Array {
  let length = bytes.length
  while (length > 0 && bytes[length - 1] === UNTOUCHED) length--
  return bytes.subarray(0, length)
}
function numbersIn(bytes: Uint8Array): string | undefined {
  const { length } = bytes
  if (length % WORD_BYTES !== 0 || length > FEW_WORDS * WORD_BYTES) return undefined
  const copy = bytes.slice()
  if (length === LONG_BYTES) {
    const long = new BigInt64Array(copy.buffer)[0]!
    const [low, high] = new Int32Array(copy.buffer) as unknown as [number, number]
    return high === 0 || high === -1 ? String(long) : `[${low} ${high}]`
  }
  const words = new Int32Array(copy.buffer)
  return words.length === 1 ? String(words[0]) : `[${words.join(" ")}]`
}
function resultIn(
  name: string,
  index: number,
  bytes: Uint8Array,
  files: Files,
): string | undefined {
  const written = writtenOf(bytes)
  if (written.length === 0) return undefined
  const decoder = index === 0 ? DECODERS[name] : undefined
  if (decoder && written.length >= (LEAST[name] ?? 0)) return decoder(written, files)
  const numbers = numbersIn(written)
  if (numbers === undefined) return bytesIn(written)
  const isAll = written.length === bytes.length
  return isAll ? numbers : `${numbers} (${written.length} of ${bytes.length} bytes)`
}
/** What a call read into the pieces of its list. */
const READS: readonly string[] = ["fd_read", "fd_pread"]

/** What has changed outside of the room that the call had. */
function elsewhere(
  before: Uint8Array,
  after: Uint8Array,
  rooms: readonly Room[],
): string | undefined {
  let [first, last] = [after.length, -1]
  for (let at = 0; at < after.length; at++) {
    if (before[at] === after[at]) continue
    if (rooms.some((room) => at >= room.at && at < room.at + room.length)) continue
    first = Math.min(first, at)
    last = at
  }
  if (last < 0) return undefined
  return `at ${first}: ${bytesIn(after.slice(first, last + 1))}`
}
/** One line for a call that a program has made. `before` is what its memory was. */
export function callIn(
  name: string,
  answer: Answer,
  program: Program,
  before: Uint8Array,
  files: Files,
): string {
  const { bytes, rooms } = program
  const results = rooms.map(({ at, length }, i) =>
    resultIn(name, i, bytes.slice(at, at + length), files),
  )
  const isRead = READS.includes(name) && answer === 0
  const moved = isRead ? program.moved() : new Uint8Array(0)
  const others = elsewhere(before, bytes, rooms.concat({ at: BUFFER, length: moved.length }))
  const parts = results.concat(isRead ? bytesIn(moved) : undefined, others)
  return [`${name} → ${answerOf(name, answer)}`]
    .concat(parts.filter((part) => part !== undefined))
    .join(", ")
}
