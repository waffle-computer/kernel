/** What calls that are under way have asked the disk Worker and the page for so far. A call that has to wait is made again from its start. */
import { MAX_PROCS } from "../combined/kernel/layout.ts"

/** Who waits, when it is no process. */
export const Waiter = {
  /** Nobody can wait here. Whoever needs the disk then has forgotten to say for whom. */
  NOBODY: -1,
  /** Work of the Worker or the page itself, in `Files.patient`. */
  OWN: -2,
} as const

/** One of each for a process, and the last for `Waiter.OWN`. */
export class Askings {
  /** 1 when anything else here says something about the call. */
  readonly any = new Uint8Array(MAX_PROCS + 1)
  /** How often it has asked for room, for names, and for the rest of a read. */
  readonly room = new Uint8Array(MAX_PROCS + 1)
  readonly names = new Uint16Array(MAX_PROCS + 1)
  readonly reads = new Uint8Array(MAX_PROCS + 1)
  /** The commit that it waits for, or 0. */
  readonly ticket = new Int32Array(MAX_PROCS + 1)
  /** 1 when the page has said that there is no such name, and the call has believed it. */
  readonly told = new Uint8Array(MAX_PROCS + 1)
  /** The number of the file that it fills, and how many bytes that has already. */
  readonly file = new Int32Array(MAX_PROCS + 1)
  readonly filled = new Float64Array(MAX_PROCS + 1)

  forget(who: number): void {
    this.any[who] = this.room[who] = this.names[who] = this.reads[who] = this.ticket[who] = this.told[who] = this.file[who] = this.filled[who] = 0
  }
}
