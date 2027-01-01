/** Which open file and which rows belong to which side of a connection, and whether a change of the tables is what a call has to do. */
import { SMALL_PIPE_BYTES } from "../../../../kernel/tables/layout.ts"
import type { Note, Rules } from "../../threads.ts"
import type { Changes, Committed } from "./changes.ts"
import { Comes, End, type Listener, type Result } from "./model.ts"
import { type Call, GIVES_FILE, type Party } from "./party.ts"
import { N, Saw, type SocketPlan } from "./plan.ts"
import { IN_VAIN, SocketMoment as Moment, SocketProperty as Property } from "./properties.ts"

/** The open file of the listener. It is the first one that anybody makes. Others get its number once it is closed. */
export const LISTENER_FILE = 0
/** One for each way. */
const PIPES_OF_ONE = 2
/** Where a socket is, and the pipe that brings its bytes. */
interface Place {
  readonly socket: number
  readonly pipe?: number
}

export class Sockets {
  /** Whose side of a connection an open file is. */
  private readonly files = new Map<number, Party>()
  private readonly places = new Map<End, Place>()
  /** For whom a pipe has bytes. */
  private readonly pipes = new Map<number, End>()
  /** Connections have so many of them. */
  private pipesTaken = 0
  /** Somebody still has the listener. */
  isListenerOpen = true
  constructor(
    private readonly rules: Rules,
    private readonly plan: SocketPlan,
    private readonly parties: readonly Party[],
    private readonly listener: Listener,
    private readonly changes: Changes,
  ) {}
  /** Whether there are pipes for one more connection. */
  get hasPipes(): boolean {
    return this.plan.connections * PIPES_OF_ONE - this.pipesTaken >= PIPES_OF_ONE
  }
  /** Somebody has made a change. */
  made(made: Committed, note: Note, party: Party): void {
    for (const [pipe, room] of made.rooms) {
      const end = this.pipes.get(pipe)
      if (end) end.room = room
    }
    const { call } = party
    if (call && call.answer === undefined) this.takesEffect(made, note, party, call)
    for (const worker of made.returned) this.parties[worker]!.hasBlock = false
    for (const worker of made.lent) this.parties[worker]!.hasBlock = true
    this.pipesTaken += made.pipes
    for (const file of made.closed) this.closes(file, note)
    this.isAll(made, note)
  }
  private takesEffect(made: Committed, note: Note, party: Party, call: Call): void {
    const result = call.look(call.hasWaited)
    call.seen = result
    if (this.isOnlyLoan(made, note, result)) return void (call.isLeftOut = true)
    if (result.comes === Comes.WAITS) return void (call.hasWaited = true)
    call.isLeftOut = this.isNothing(made, call.does, result)
    if (call.isLeftOut) return
    if (result.comes === Comes.JOINS) {
      result.change()
      this.joins(made, note, party.end!)
      call.answer = result.answer
      if (call.answer === undefined) {
        call.hasWaited = true
        call.looks()
      }
      return
    }
    if (result.comes === Comes.ANSWERS) {
      result.change()
      call.answer = result.answer
      return result.answer === 0 ? this.follows(made, note, party, call.does) : undefined
    }
    const { bytes } = result
    const isWrite = call.does === N.WRITES
    const pipe = this.places.get(isWrite ? party.end!.peer! : party.end!)!.pipe!
    const moved = (made.moved.get(pipe) ?? 0) * (isWrite ? 1 : -1)
    made.moved.delete(pipe)
    this.rules.always(
      Property.BYTES,
      moved === bytes,
      "a call moved more bytes than it should, or fewer",
      `${moved} bytes and not ${bytes}, by actor ${note.actor} at step ${note.step}`,
    )
    if (moved !== bytes) return
    if (party.hasBlock) this.rules.sometimes(Moment.THROUGH_BLOCK)
    result.change()
    call.answer = bytes
  }
  /**
   * Its Worker has only got a block for the bytes, or has given it back with nothing sent. The call goes on after both. Nobody else
   * writes there, so the block goes back only when the connection takes nothing any more.
   */
  private isOnlyLoan(
    { lent, moved, returned }: Committed,
    { actor, step }: Note,
    { comes }: Result,
  ): boolean {
    if (moved.size > 0) return false
    const isInVain = returned.includes(actor)
    if (isInVain) {
      this.rules.sometimes(IN_VAIN)
      this.rules.always(
        Property.BYTES,
        comes !== Comes.MOVES,
        "a block went back although the connection could take its bytes",
        `by actor ${actor} at step ${step}`,
      )
    }
    return isInVain || lent.includes(actor)
  }
  /** Whether nothing of what a call comes to is in its change. It has only noted that it waits then. */
  private isNothing({ joined, moved, opened }: Committed, does: N, result: Result): boolean {
    if (result.comes === Comes.JOINS) return joined.length === 0
    if (result.comes === Comes.MOVES) return moved.size === 0
    if (result.comes === Comes.WAITS || result.answer !== 0) return false
    return GIVES_FILE.has(does) && opened.length === 0
  }
  /** What else there is after a call that has worked. */
  private follows(made: Committed, note: Note, party: Party, does: N): void {
    if (does === N.MAKES) return this.makes(made, party)
    if (does === N.ACCEPTS) return this.accepts(made, note, party)
  }
  private makes(made: Committed, party: Party): void {
    const opened = made.opened.pop()!
    party.end = new End(this.plan.isLocal)
    this.files.set(opened.file, party)
    this.places.set(party.end, { socket: opened.socket })
  }
  /** The kernel makes the other side at once, and the listener has that until somebody accepts it. */
  private joins(made: Committed, { actor, step }: Note, end: End): void {
    const { socket } = this.places.get(end)!
    const other = made.joined.find((row) => row !== socket)
    const isRight = made.joined.length === 2 && made.joined.includes(socket)
    this.rules.always(
      Property.ACCEPTED,
      isRight,
      "a connection was made between others than it should",
      `sockets ${made.joined.join(" and ")} by actor ${actor} at step ${step}`,
    )
    if (!isRight) return
    made.joined.length = 0
    this.place(end, socket)
    this.place(end.peer!, other!)
  }
  private place(end: End, socket: number): void {
    // The number of a pipe counts from 1 there.
    const pipe = this.changes.wordOf(Saw.INCOMING, socket)! - 1
    this.places.set(end, { socket, pipe })
    this.pipes.set(pipe, end)
    end.room = this.changes.wordOf(Saw.ROOM, pipe) ?? SMALL_PIPE_BYTES
  }
  private accepts(made: Committed, { actor, step }: Note, party: Party): void {
    const opened = made.opened.pop()!
    const { socket } = this.places.get(party.end!)!
    this.rules.always(
      Property.ACCEPTED,
      opened.socket === socket,
      "somebody did not get the connection that has waited longest",
      `actor ${actor} at step ${step} got socket ${opened.socket} and not ${socket}`,
    )
    this.files.set(opened.file, party)
  }
  private closes(file: number, { step }: Note): void {
    if (file === LISTENER_FILE && this.isListenerOpen) return this.closesListener(step)
    const party = this.files.get(file)
    this.files.delete(file)
    this.rules.always(
      Property.OPEN,
      party !== undefined && (party.hasClosed || party.isGone),
      "a connection was closed while somebody could still use it",
      `file ${file} at step ${step}`,
    )
    party?.end?.close()
    if (party) party.end = undefined
  }
  private closesListener(step: number): void {
    const { listener, parties, plan, rules } = this
    this.isListenerOpen = false
    const users = parties.slice(0, plan.servers.length)
    rules.always(
      Property.OPEN,
      users.every(({ hasLeft, isGone }) => hasLeft || isGone),
      "the listener was closed while somebody could still use it",
      `at step ${step}`,
    )
    if (listener.queue.length > 0) rules.sometimes(Moment.DROPPED)
    listener.close()
  }
  /** Nobody has asked for any more than that. */
  private isAll({ opened, joined, moved }: Committed, { actor, step }: Note): void {
    const by = `by actor ${actor} at step ${step}`
    this.rules.always(
      Property.ACCEPTED,
      opened.length === 0 && joined.length === 0,
      "somebody got a socket or a connection that no call asked for",
      `${opened.length} files and ${joined.length} sides, ${by}`,
    )
    this.rules.always(
      Property.BYTES,
      moved.size === 0,
      "bytes went into a pipe or out of it that no call has moved",
      `${Array.from(moved, ([pipe, bytes]) => `${bytes} at pipe ${pipe}`).join(", ")}, ${by}`,
    )
  }
}
