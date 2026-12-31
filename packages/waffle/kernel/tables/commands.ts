import { COMMAND_BASE, COMMAND_WORDS } from "./layout.ts"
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

/** When a process began. A later one can have the same number and row, but not this. */
export function beganAt({ buffer, byteOffset }: Int32Array, slot: number): number {
  const at = COMMAND_BASE + slot * COMMAND_WORDS + C.Started
  return new Float64Array(buffer, byteOffset + at * Int32Array.BYTES_PER_ELEMENT, 1)[0]!
}

export const NAME_BYTES = 15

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
export class CommandReader {
  protected readonly bytes: Uint8Array
  protected readonly f64: Float64Array
  constructor(
    protected readonly words: Int32Array,
    private readonly processes: number,
  ) {
    this.bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
    this.f64 = new Float64Array(
      words.buffer,
      words.byteOffset,
      Math.floor(words.byteLength / Float64Array.BYTES_PER_ELEMENT),
    )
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
      const command = {
        started: this.f64[(row + C.Started) >> 1]!,
        path,
        args,
        name: name.slice(0, name.indexOf("\0") & 0xf),
      }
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

/** What a file is about its process. Those of no process are about the machine. */
export enum Entry {
  /** The root itself, which is an inode. */
  TOP = 0,
  SELF,
  CPUINFO,
  LOADAVG,
  MEMINFO,
  MACHINE_STAT,
  UPTIME,
  SYS,
  SYS_KERNEL,
  OSRELEASE,
  PID_MAX,
  PROCESS,
  CMDLINE,
  COMM,
  CWD,
  EXE,
  FDS,
  ROOT,
  STAT,
  STATM,
  STATUS,
  TASKS,
  TASK,
  TASK_COMM,
  TASK_STAT,
  TASK_STATUS,
  /** Descriptor 0. The others follow. */
  FD = 64,
}

/** More than `Entry.FD` and all descriptors. */
export const ENTRIES = 2048
