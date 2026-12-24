/**
 * The one open file from which a program starts. Its name is followed once. Whatever is asked afterwards is asked of the
 * file that was opened, because by then the name, or a link on the way to it, may lead to another one.
 */
import type { ExecRequest } from "../abi/calls.ts"
import { ENOMEM, ETXTBSY } from "../abi/wire.ts"
import { type Files, newStat, type StoreStat as Stat, Time } from "../core.ts"
import { nsAt } from "../../store/time.ts"
import type { Program } from "./program.ts"

/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18

/**
 * Which file, and which contents of it. No two have the same, also when the contents were replaced under the same number and
 * with the same date: `cp -p` and `tar` set that, and no program can set when the contents changed.
 */
export const keyOf = ({ volume, ino, times }: Stat): string =>
  `${volume}:${ino}:${nsAt(times, Time.CONTENTS)}`

export class ProgramFile {
  /** Which contents it had when it was opened. */
  readonly key: string
  /** Where the store has it, for as long as it is open. */
  readonly row: number
  private readonly size: number
  private bytes = new Uint8Array(0)
  /** So many of them are there. */
  private at = 0

  /** `stat` is what the open file was then. */
  constructor(
    private readonly files: Files,
    readonly handle: number,
    stat: Stat,
  ) {
    this.key = keyOf(stat)
    this.row = stat.row
    this.size = stat.size
  }

  /**
   * All of its bytes, for a call of `waiter`. `BLOCK` while the disk brings them, and what is there already is kept. When
   * somebody has written to the file since it was opened they may be parts of two programs, and so nobody gets them.
   */
  readAll(waiter: number): Uint8Array | number {
    const bytes = this.read(this.size, waiter)
    if (typeof bytes === "number") return bytes
    const now = newStat()
    const errno = this.files.fstat(this.handle, now)
    if (errno < 0) return errno
    return keyOf(now) === this.key ? bytes : -ETXTBSY
  }
  /** The same for the first `length` bytes, or for all when there are fewer, whatever they are by now. */
  read(length: number, waiter: number): Uint8Array | number {
    const { files, handle } = this
    const end = Math.min(length, this.size)
    if (!this.hasRoom(end)) return -ENOMEM
    for (let n = 1; n > 0 && this.at < end; this.at += n) {
      files.waiter = waiter
      const into = this.bytes.subarray(this.at, Math.min(end, this.at + READ_BYTES))
      n = files.waited(files.readAt(handle, into, this.at))
      if (n < 0) return n
    }
    return this.bytes.subarray(0, Math.min(end, this.at))
  }
  private hasRoom(length: number): boolean {
    if (this.bytes.length >= length) return true
    const bytes = roomFor(length)
    if (!bytes) return false
    bytes.set(this.bytes.subarray(0, this.at))
    this.bytes = bytes
    return true
  }
  /** Whoever compiles it has a copy. If they are needed again, they are read again. */
  forget(): void {
    this.bytes = new Uint8Array(0)
    this.at = 0
  }
  close(): void {
    this.files.close(this.handle)
  }
}
/** `undefined` when no array can be so long. A file can, as it needs no place where nobody has written. */
function roomFor(length: number): Uint8Array<ArrayBuffer> | undefined {
  try {
    return new Uint8Array(length)
  } catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
}

/** What a call that starts a program has found out. When it has to wait it is made again, and goes on from here. */
export interface Starting {
  /** What the program has asked for. If a signal handler leaves the call, the next one has another request. */
  readonly asked: ExecRequest
  /** The name that it has been asked for by. */
  readonly name: string
  /** What to start. A script puts its interpreter here. */
  request: ExecRequest
  /** How many scripts were on the way. */
  scripts: number
  /** Not for a program that is known without a look into its file. */
  file: ProgramFile | undefined
  /** What the file is, once that is certain. */
  program: Program | undefined
}
