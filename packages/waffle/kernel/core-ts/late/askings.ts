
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
