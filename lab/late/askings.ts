/** What calls that are under way have asked the disk Worker and the page for so far. A call that has to wait is made again from its start. */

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
  readonly any: Uint8Array
  /** How often it has asked for room, for names, and for the rest of a read. */
  readonly room: Uint8Array
  readonly names: Uint16Array
  readonly reads: Uint8Array
  /** The commit that it waits for, or 0. */
  readonly ticket: Int32Array
  /** 1 when the page has said that there is no such name, and the call has believed it. */
  readonly told: Uint8Array
  /** The number of the file that it fills, and how many bytes that has already. */
  readonly file: Int32Array
  readonly filled: Float64Array

  constructor(private readonly processes: number) {
    const count = processes + 1
    this.any = new Uint8Array(count)
    this.room = new Uint8Array(count)
    this.names = new Uint16Array(count)
    this.reads = new Uint8Array(count)
    this.ticket = new Int32Array(count)
    this.told = new Uint8Array(count)
    this.file = new Int32Array(count)
    this.filled = new Float64Array(count)
  }
  /** Where the notes about whoever waits are. */
  of(waiter: number): number {
    return waiter < 0 ? this.processes : waiter
  }

  forget(who: number): void {
    this.any[who] = this.room[who] = this.names[who] = this.reads[who] = this.ticket[who] = this.told[who] = this.file[who] = this.filled[who] = 0
  }
}
