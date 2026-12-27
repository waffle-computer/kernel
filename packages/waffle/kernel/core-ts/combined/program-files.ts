/**
 * The files of programs, as a Worker looks for them, opens and reads them. The core in Rust does that where it can. It leaves to
 * TypeScript what is computed, as in `/proc`.
 */
import { EACCES } from "../../abi/wire.ts"
import { nsAt } from "../../../store/time.ts"
import { newStat, OpenFlag, ROOT_INO, type Stat, Time } from "../files/src/store.ts"
import type { CombinedCalls } from "./calls.ts"
import type { Task } from "./task.ts"
import type { Unfinished } from "./unfinished.ts"

const SLASH = 47
const NOTHING = new Uint8Array(0)

/** Which file, and which contents of it. */
export interface Contents {
  readonly volume: number
  readonly ino: number
  /** When it got them. No program can set that. */
  readonly version: bigint
}
/** What a start has to know about a file. */
export interface ProgramFacts extends Contents {
  /** See `keyOf`. */
  readonly key: string
  /** Where the store has it, for as long as it is open. */
  readonly row: number
  readonly size: number
  /** What stands for its contents while they are in the system image or with the page. */
  readonly source: Int32Array | undefined
  /** By this the Worker has it open. 0 when it was only found. */
  readonly handle: number
}
/**
 * No two contents have the same, also when they were replaced under the same number and with the same date: `cp -p` and `tar` set
 * that.
 */
export const keyOf = ({ volume, ino, version }: Contents): string => `${volume}:${ino}:${version}`
export const versionOf = ({ times }: Pick<Stat, "times">): bigint => nsAt(times, Time.CONTENTS)

const factsOf = (stat: Stat, handle: number): ProgramFacts => {
  const { volume, ino, row, size, aux, source } = stat
  const version = versionOf(stat)
  return { volume, ino, version, key: keyOf({ volume, ino, version }), row, size, source: aux === 0 ? undefined : source.slice(), handle }
}

export class ProgramFiles {
  private readonly stat = newStat()

  constructor(private readonly calls: CombinedCalls) {}

  /** What is at `path`, for a process that would start it. `BLOCK` while its name may still come, or a negative errno. */
  find(p: Task, path: string, by: Unfinished): ProgramFacts | number {
    return this.calls.kernel.core?.findProgram(p.slot, path, by) ?? this.findHere(p, path)
  }
  /** The same, and the Worker has the file open from then on. */
  open(p: Task, path: string, by: Unfinished): ProgramFacts | number {
    return this.calls.kernel.core?.openProgram(p.slot, path, by) ?? this.openHere(p, path)
  }
  /** What the open file is by now. */
  now(slot: number, handle: number): ProgramFacts | number {
    return this.calls.kernel.core?.openedProgram(slot, handle) ?? this.nowHere(handle)
  }
  /** Bytes from `at` on, and how many: it may be fewer than there are, but none only at the end. `BLOCK` while the disk brings them. */
  read(slot: number, handle: number, into: Uint8Array, at: number, by: Unfinished): number {
    return this.calls.kernel.core?.readProgram(slot, handle, into, at, by) ?? this.readHere(handle, into, at, by)
  }
  /** 0 when the contents of the file are in the store. `BLOCK` while they come, or why they can't. `undefined` when TypeScript has to do it. */
  bring(handle: number, by: Unfinished): number | undefined {
    return this.calls.kernel.core?.readProgram(by.waiter, handle, NOTHING, 0, by)
  }
  /** The thread `slot` has this very file open too, so that another Worker can read it, see `Kernel.keepProgram`. */
  keep(slot: number, handle: number): number {
    return this.calls.kernel.core?.keepProgram(slot, handle) ?? this.calls.keepProgram(slot, handle)
  }
  close(slot: number, handle: number): void {
    if (this.calls.kernel.core?.forgetProgram(slot, handle) === undefined) this.calls.files.close(handle)
  }

  private findHere(p: Task, path: string): ProgramFacts | number {
    const { calls, stat } = this
    const { files } = calls
    calls.mayWait(p)
    const errno = files.waited(files.stat(this.dirOf(p, path), path, true, stat))
    return errno < 0 ? errno : this.runnable(0)
  }
  private openHere(p: Task, path: string): ProgramFacts | number {
    const { calls, stat } = this
    const { files } = calls
    calls.mayWait(p)
    // Whoever may execute it needs no right to read it.
    const handle = files.waited(files.open(this.dirOf(p, path), path, OpenFlag.PATH, 0))
    if (handle < 0) return handle
    files.fstat(handle, stat)
    const facts = this.runnable(handle)
    if (typeof facts === "number") files.close(handle)
    return facts
  }
  private runnable(handle: number): ProgramFacts | number {
    return this.calls.files.mayRun(this.stat) ? factsOf(this.stat, handle) : -EACCES
  }
  private nowHere(handle: number): ProgramFacts | number {
    const errno = this.calls.files.fstat(handle, this.stat)
    return errno < 0 ? errno : factsOf(this.stat, handle)
  }
  private readHere(handle: number, into: Uint8Array, at: number, by: Unfinished): number {
    const { files } = this.calls
    files.waiter = by.waiter
    return files.waited(files.readAt(handle, into, at))
  }
  /** Where a path of the process starts. What follows is done for its user. */
  private dirOf(p: Task, path: string): number {
    const { calls } = this
    calls.actFor(p.home)
    return path.charCodeAt(0) === SLASH ? ROOT_INO : calls.cwd(p)
  }
}
