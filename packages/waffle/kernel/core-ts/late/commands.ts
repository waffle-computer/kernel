/**
 * What `/proc` tells about a process beyond the kernel's rows: which file it runs, with which arguments, under which name,
 * and since when. It is in shared memory, because each Worker computes `/proc` itself, also for processes of others.
 *
 * The one thread of a process writes its row without the lock, because nobody else does. Whoever makes a process has the lock,
 * and so has each of several threads. A reader takes no lock: the sequence word is odd while the row changes.
 */
import { sharedNow } from "../../../store/clock.ts"
import { COMMAND_BASE, COMMAND_WORDS, NONE } from "../combined/kernel/layout.ts"

export enum C {
  Seq = 0,
  /** Milliseconds since 1970, a double. */
  Started = 2,
  /** 15 bytes and a zero, as Linux has it. */
  Name = 4,
  PathBytes = 8,
  ArgumentBytes = 9,
  /** The path, then the arguments with a zero after each. What does not fit is cut off. */
  Text = 10,
}
/** The words that say when a process began: the only ones that differ when the same calls are made again. */
export const STARTED_FIELDS: readonly number[] = [C.Started, C.Started + 1]
export const NAME_BYTES = 15
const TEXT_BYTES = (COMMAND_WORDS - C.Text) * 4
const TRIES = 100

export interface Command {
  readonly started: number
  readonly name: string
  readonly path: string
  readonly args: string
}
/** What a process runs. */
export interface Runs {
  readonly path: string
  /** With a zero after each. */
  readonly args: Uint8Array
  /** Where the name of the process comes from, which is the last part. It can be that of a script. */
  readonly name: string
}

/** The page can read a command while the process is changing its name. */
class CommandReader {
  protected readonly bytes: Uint8Array
  protected readonly f64: Float64Array
  constructor(protected readonly words: Int32Array, private readonly processes: number) {
    this.bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
    this.f64 = new Float64Array(words.buffer, words.byteOffset, words.length >> 1)
  }
  of(slot: number): Command {
    if (slot < 0 || slot >= this.processes) throw new RangeError(`no process ${slot}`)
    const { words } = this
    const row = COMMAND_BASE + slot * COMMAND_WORDS
    for (let tries = 0; ; tries++) {
      const seq = Atomics.load(words, row + C.Seq)
      const pathBytes = words[row + C.PathBytes]!
      const path = this.text(row + C.Text, 0, pathBytes)
      const args = this.text(row + C.Text, pathBytes, words[row + C.ArgumentBytes]!)
      const name = this.text(row + C.Name, 0, NAME_BYTES)
      const command = { started: this.f64[(row + C.Started) >> 1]!, path, args, name: name.slice(0, name.indexOf("\0") & 0xf) }
      const isWhole = (seq & 1) === 0 && Atomics.load(words, row + C.Seq) === seq
      if (isWhole || tries === TRIES) return command
    }
  }
  private text(at: number, from: number, length: number): string {
    let text = ""
    for (let i = 0; i < length; i++) text += String.fromCharCode(this.bytes[at * 4 + from + i]!)
    return text
  }
}

export class Commands extends CommandReader {
  private change(slot: number, work: (row: number) => void): void {
    const row = COMMAND_BASE + slot * COMMAND_WORDS
    // One that was cut short left it odd.
    Atomics.store(this.words, row + C.Seq, this.words[row + C.Seq]! | 1)
    work(row)
    Atomics.add(this.words, row + C.Seq, 1)
  }
  /** A new process runs what its parent does, until `exec`, and has the name of the thread that made it. */
  born(parent: number, slot: number, maker = parent): void {
    this.change(slot, (row) => {
      const { words } = this
      this.f64[(row + C.Started) >> 1] = sharedNow()
      if (parent === NONE) return void words.fill(0, row + C.Name, row + C.Text)
      const from = COMMAND_BASE + parent * COMMAND_WORDS
      const used = C.Text + ((words[from + C.PathBytes]! + words[from + C.ArgumentBytes]! + 3) >> 2)
      words.copyWithin(row + C.Name, from + C.Name, from + used)
      this.nameLike(row, maker)
    })
  }
  /** A thread has the name of the one that made it, until somebody gives it another. */
  threadBorn(maker: number, slot: number): void {
    this.change(slot, (row) => {
      this.f64[(row + C.Started) >> 1] = sharedNow()
      this.nameLike(row, maker)
    })
  }
  private nameLike(row: number, slot: number): void {
    const from = COMMAND_BASE + slot * COMMAND_WORDS
    this.words.copyWithin(row + C.Name, from + C.Name, from + C.PathBytes)
  }
  /** `exec`: another file, and the name of what was asked for, which can be a script. */
  runs(slot: number, { path, args, name }: Runs): void {
    this.change(slot, (row) => {
      const { words, bytes } = this
      const text = (row + C.Text) * 4
      const pathBytes = Math.min(path.length, TEXT_BYTES)
      const argumentBytes = Math.min(args.length, TEXT_BYTES - pathBytes)
      for (let i = 0; i < pathBytes; i++) bytes[text + i] = path.charCodeAt(i)
      for (let i = 0; i < argumentBytes; i++) bytes[text + pathBytes + i] = args[i]!
      words[row + C.PathBytes] = pathBytes
      words[row + C.ArgumentBytes] = argumentBytes
      this.putName(row, name.slice(name.lastIndexOf("/") + 1))
    })
  }
  rename(slot: number, name: string): void {
    this.change(slot, (row) => this.putName(row, name))
  }
  private putName(row: number, name: string): void {
    const at = (row + C.Name) * 4
    for (let i = 0; i <= NAME_BYTES; i++) this.bytes[at + i] = i < NAME_BYTES && i < name.length ? name.charCodeAt(i) : 0
  }
}
