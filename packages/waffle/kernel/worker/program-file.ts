/**
 * The one open file from which a program starts. Its name is followed once. Whatever is asked afterwards is asked of the
 * file that was opened, because by then the name, or a link on the way to it, may lead to another one.
 */
import { ENOMEM, ETXTBSY } from "../abi/wire.ts"
import type { ProgramFacts, ProgramFiles, Unfinished } from "../core.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import type { Held, MemoryBudget } from "./memory-budget.ts"

/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18
/** No engine compiles a module that is longer: https://webassembly.github.io/spec/js-api/#limits */
const MOST_BYTES = 1 << 30

/** The bytes of a program for whoever compiles it. Nobody else has them, and they count until they are given back. */
export interface Lent extends Held {
  readonly bytes: Uint8Array<ArrayBuffer>
}

export class ProgramFile {
  private bytes = new Uint8Array(0)
  private held: Held | undefined
  /** So many of them are there. */
  private at = 0

  /** `facts` are what it was when it was opened, or when its contents came. `slot` has it open, and `by` waits for its bytes. */
  constructor(
    private readonly files: ProgramFiles,
    private readonly slot: number,
    private readonly facts: ProgramFacts,
    private readonly budget: MemoryBudget,
    private readonly by: Unfinished,
  ) {}
  /** Which contents it had then. */
  get key(): string {
    return this.facts.key
  }
  /** Its contents are still to come. Until then the page may not know which they are, or how many bytes. */
  get isPending(): boolean {
    return this.facts.source !== undefined
  }
  get handle(): number {
    return this.facts.handle
  }

  /**
   * All of its bytes. `BLOCK` while the disk brings them, and what is there already is kept. When somebody has written to the
   * file since it was opened they may be parts of two programs, and so nobody gets them.
   */
  readAll(): Uint8Array | number {
    const bytes = this.read(this.facts.size)
    if (typeof bytes === "number") return bytes
    const now = this.now()
    if (typeof now === "number") return now
    return now.key === this.key ? bytes : -ETXTBSY
  }
  /** The same for the first `length` bytes, or for all when there are fewer, whatever they are by now. */
  read(length: number): Uint8Array | number {
    const { files, slot, handle, by } = this
    const end = Math.min(length, this.facts.size)
    if (!this.hasRoom(end)) return -ENOMEM
    for (let n = 1; n > 0 && this.at < end; this.at += n) {
      const into = this.bytes.subarray(this.at, Math.min(end, this.at + READ_BYTES))
      n = files.read(slot, handle, into, this.at, by)
      if (n < 0) return n
    }
    return this.bytes.subarray(0, Math.min(end, this.at))
  }
  /** What it is by now. */
  now(): ProgramFacts | number {
    return this.files.now(this.slot, this.handle)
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
    this.files.close(this.slot, this.handle)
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
