/**
 * The one open file from which a program starts. Its name is followed once. Whatever is asked afterwards is asked of the
 * file that was opened, because by then the name, or a link on the way to it, may lead to another one.
 */
import { ENOMEM, ETXTBSY } from "../abi/wire.ts"
import { type Files, newStat, type StoreStat as Stat, Time } from "../core.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { nsAt } from "../../store/time.ts"
import type { Held, MemoryBudget } from "./memory-budget.ts"

/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18
/** No engine compiles a module that is longer: https://webassembly.github.io/spec/js-api/#limits */
const MOST_BYTES = 1 << 30

/**
 * Which file, and which contents of it. No two have the same, also when the contents were replaced under the same number and
 * with the same date: `cp -p` and `tar` set that, and no program can set when the contents changed.
 */
export const keyOf = (stat: Stat): string => keyWith(stat, versionOf(stat))
const versionOf = ({ times }: Stat): bigint => nsAt(times, Time.CONTENTS)
const keyWith = ({ volume, ino }: Pick<Stat, "volume" | "ino">, version: bigint): string =>
  `${volume}:${ino}:${version}`

/** The bytes of a program for whoever compiles it. Nobody else has them, and they count until they are given back. */
export interface Lent extends Held {
  readonly bytes: Uint8Array<ArrayBuffer>
}

export class ProgramFile {
  /** Which contents it had when it was opened, or when they came. */
  readonly key: string
  /** What tells them from others that this file has had. */
  readonly version: bigint
  /** The key of this file with the contents of another time. */
  readonly keyAt: (version: bigint) => string
  /** Its contents are still to come. Until then the page may not know which they are, or how many bytes. */
  readonly isPending: boolean
  /** Where the store has it, for as long as it is open. */
  readonly row: number
  private readonly size: number
  private bytes = new Uint8Array(0)
  private held: Held | undefined
  /** So many of them are there. */
  private at = 0

  /** `stat` is what the open file was then. */
  constructor(
    private readonly files: Files,
    readonly handle: number,
    stat: Stat,
    private readonly budget: MemoryBudget,
  ) {
    const { volume, ino } = stat
    this.version = versionOf(stat)
    this.keyAt = (version) => keyWith({ volume, ino }, version)
    this.key = this.keyAt(this.version)
    this.isPending = stat.aux !== 0
    this.row = stat.row
    this.size = stat.size
  }

  /**
   * All of its bytes, for a call of `waiter`. `BLOCK` while the disk brings them, and what is there already is kept. When
   * somebody has written to the file since it was opened they may be parts of two programs, and so nobody gets them. Nor
   * when they are still to come: whoever found the program has waited for that, so this is another one by now.
   */
  readAll(waiter: number): Uint8Array | number {
    if (this.isPending) return -ETXTBSY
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
    // A file can be as long as this and take no room anywhere, because nobody has written into it.
    const held = length > MOST_BYTES ? undefined : this.budget.hold(length)
    const bytes = held && roomFor(length)
    if (!bytes) {
      held?.back()
      return false
    }
    bytes.set(this.bytes.subarray(0, this.at))
    this.held?.back()
    this.bytes = bytes
    this.held = held
    return true
  }
  /** All that `readAll` has read, without a copy. If somebody needs the bytes again, they are read again. */
  lend(): Lent {
    const { bytes, held } = this
    this.held = undefined
    this.forget()
    return { bytes, back: () => held?.back() }
  }
  /** Nobody needs them now. */
  forget(): void {
    this.held?.back()
    this.held = undefined
    this.bytes = new Uint8Array(0)
    this.at = 0
  }
  close(): void {
    this.forget()
    this.files.close(this.handle)
  }
}
/** `undefined` when the engine has no array that is so long. */
function roomFor(length: number): Uint8Array<ArrayBuffer> | undefined {
  try {
    return new Uint8Array(length)
  } catch (error) {
    if (isFailedAllocation(error)) return undefined
    throw error
  }
}
