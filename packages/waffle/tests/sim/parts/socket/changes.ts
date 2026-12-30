/** What has really changed in the tables when somebody has made a change, put together from its single stores. */
import { Kind } from "../../../../kernel/tables/kinds.ts"
import { NOBODY } from "../../lock/owners.ts"
import type { Note } from "../../threads.ts"
import { Saw } from "./plan.ts"

/** Rows of one table have fewer numbers than this. */
const ROWS = 4096
const keyOf = (what: Saw, row: number): number => what * ROWS + row

export interface Opened {
  readonly file: number
  readonly socket: number
}
export class Committed {
  readonly opened: Opened[] = []
  readonly closed: number[] = []
  /** Sockets that have another side now. */
  readonly joined: number[] = []
  /** By the pipe: how many bytes went in, or out when it is below 0. */
  readonly moved = new Map<number, number>()
  /** By the pipe: how many bytes find room there now. */
  readonly rooms = new Map<number, number>()
  /** Workers that have got a block for a long write, and those that don't have theirs any more. */
  readonly lent: number[] = []
  readonly returned: number[] = []
  /** So many more pipes have somebody, or fewer. */
  pipes = 0
  /** A pipe that nobody has says no more what it said when somebody had it. */
  hasClearedFree = false
  /** Words were changed, and each of them says again what it said before. */
  isTakenBack = false
}
export class Changes {
  /** What each word was before the change that somebody is making. */
  private readonly before = new Map<number, number>()
  private readonly words = new Map<number, number>()

  see({ kind, a: row, b: old, d: now }: Note): void {
    const key = keyOf(kind, row)
    if (!this.before.has(key)) this.before.set(key, old)
    this.words.set(key, now)
  }
  /** As the word is now. Nothing that was made before the run is there. */
  wordOf(what: Saw, row: number): number | undefined {
    return this.words.get(keyOf(what, row))
  }
  /** The change is made. */
  commit(): Committed {
    const made = new Committed()
    const pipes = new Set<number>()
    const changed = Array.from(this.before.keys()).filter(
      (key) => this.words.get(key) !== this.was(key),
    )
    for (const key of changed)
      this.sort(made, pipes, Math.floor(key / ROWS), key % ROWS, this.words.get(key)!)
    for (const key of changed) if (Math.floor(key / ROWS) === Saw.LOAN) this.lends(made, key)
    made.isTakenBack = this.before.size > 0 && changed.length === 0
    for (const pipe of pipes) this.count(made, pipe)
    this.before.clear()
    return made
  }
  /** Before the change. A row that nobody had may still say who was the other side of its last socket. */
  private was(key: number): number {
    const [what, state] = [Math.floor(key / ROWS), keyOf(Saw.SOCKET_STATE, key % ROWS)]
    const isNew = this.before.get(state) === 0 && this.words.get(state) !== 0
    return what === Saw.PEER && isNew ? 0 : this.before.get(key)!
  }
  private sort(made: Committed, pipes: Set<number>, what: Saw, row: number, now: number): void {
    if (what === Saw.FILE_KIND && now === 0) made.closed.push(row)
    if (what === Saw.FILE_KIND && now === Kind.SOCKET)
      made.opened.push({ file: row, socket: this.wordOf(Saw.FILE_TARGET, row) ?? 0 })
    if (what === Saw.PEER && now !== 0) made.joined.push(row)
    if (what === Saw.ROOM) made.rooms.set(row, now)
    if (what === Saw.PIPE_STATE) made.pipes += now === 0 ? -1 : 1
    if (what === Saw.HEAD || what === Saw.TAIL) pipes.add(row)
  }
  private lends(made: Committed, key: number): void {
    const [before, now] = [this.was(key), this.words.get(key)!]
    if (before !== NOBODY) made.returned.push(before)
    if (now !== NOBODY) made.lent.push(now)
  }
  /**
   * The numbers of a pipe that is new, or that nobody has any more, say nothing about bytes. Whoever takes a row that was used before
   * clears them first and only then says that it has the row. If its Worker ends in between, they stay so.
   */
  private count(made: Committed, pipe: number): void {
    const bytes = this.grown(Saw.HEAD, pipe) - this.grown(Saw.TAIL, pipe)
    const state = keyOf(Saw.PIPE_STATE, pipe)
    if (bytes === 0 || this.before.has(state)) return
    if (this.words.get(state) === 0) made.hasClearedFree = true
    else made.moved.set(pipe, bytes)
  }
  /** By how much it is more than before. Both count on around the end of a word. */
  private grown(what: Saw, row: number): number {
    const key = keyOf(what, row)
    const old = this.before.get(key)
    return old === undefined ? 0 : (this.words.get(key)! - old) | 0
  }
}
