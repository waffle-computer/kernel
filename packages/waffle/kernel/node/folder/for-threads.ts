/** How the threads of a runtime get the table, and what the page does with it when one of them ends. */
import type { MessagePort } from "node:worker_threads"
import { receiveMessageOnPort } from "node:worker_threads"
import { sleep } from "../../tables/sleep.ts"
import type { Computer } from "./computer.ts"
import type { Shared } from "./open-files.ts"
import { Table, TURNS } from "./table.ts"
import { beginTurns, isOut, nextIn, rowsIn, tellToStop, Turn, whenSo } from "./turn.ts"

/** What a thread gets. */
export interface TableMessage {
  readonly buffer: SharedArrayBuffer
  /** The number of its turn. */
  readonly thread: number
}
/** The turn of the page, which nobody ends. */
export const PAGE_TURN = 0
/** A call of the computer that takes longer than this may never end. */
const LIMIT_MS = 2000

/** For the page. */
export class ForThreads {
  constructor(
    readonly table: Table,
    private readonly computer: Computer,
    private readonly limitMs = LIMIT_MS,
  ) {}
  /** What a thread that begins with this turn has to know. */
  begin(thread: number): TableMessage {
    beginTurns(this.table.turnAt(thread))
    return { buffer: this.table.buffer, thread }
  }
  /** Before this thread is ended. Undefined when that can be done at once, and otherwise settled when it can. */
  stop(thread: number): Promise<void> | undefined {
    const words = this.table.turnAt(thread)
    return tellToStop(words) ? undefined : whenSo(() => isOut(words), this.limitMs)
  }
  /** The thread is gone. It can have been in a call that took too long, and that call is over now too. */
  ended(thread: number): void {
    const words = this.table.turnAt(thread)
    const files = this.table.leftBy(thread, rowsIn(words)).concat(nextIn(words))
    for (const file of files) this.computer.close(file)
    beginTurns(words)
  }
  /**
   * After the folder is unmounted: settled once all threads have closed what programs had open in it. A thread does that a little later
   * than the kernel tells that a program has ended.
   */
  whenClosed(): Promise<void> {
    // In this order. A row is free before its descriptor is closed, and its thread is in a call until then.
    return whenSo(() => !this.table.hasFiles && !this.isAnybodyIn(), this.limitMs)
  }
  private isAnybodyIn(): boolean {
    for (let thread = PAGE_TURN + 1; thread < TURNS; thread++)
      if (!isOut(this.table.turnAt(thread))) return true
    return false
  }
}

/** So long a thread looks for a message that was sent before it found the folder. */
const LOOKS = 1000
const LOOK_MS = 1
/** For a thread: what the page has sent. It works in the middle of a program too, when no message is told as an event. */
export function receiveFrom(port: MessagePort): Shared {
  const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  for (let looks = 0; looks < LOOKS; looks++) {
    const received = receiveMessageOnPort(port) as { readonly message: TableMessage } | undefined
    if (received) return sharedFrom(received.message)
    sleep(words, 0, 0, LOOK_MS)
  }
  throw new Error("this thread was not told of the folder that is mounted")
}
function sharedFrom({ buffer, thread }: TableMessage): Shared {
  const table = new Table(buffer)
  return { table, turn: new Turn(table.turnAt(thread)), thread }
}
