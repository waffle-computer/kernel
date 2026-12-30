/**
 * What comes out of a pipe, compared with what went in. The simulator sees where each call has put its bytes and from where another
 * one has taken them, so any number of writers and readers can be compared byte by byte.
 */
import { Errno, NONE, PIPE_BUF } from "../../../../kernel/tables/layout.ts"
import { NOBODY } from "../../lock/owners.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { joined, Queue, type Run, textOf } from "../runs.ts"
import { Beginnings } from "./beginnings.ts"
import {
  hasBegun,
  isTrying,
  N,
  ONE_STEP,
  pageOf,
  type PipePlan,
  processesOf,
  readerOf,
  Saw,
  undertakerOf,
} from "./plan.ts"
import { Room } from "./room.ts"
import { Tries, TRIES, TriesMoment } from "./tries.ts"
import { EARLY, Waits, WAITS } from "./waits.ts"

export const PipeProperty = {
  /** Every byte comes out once, in the order in which it went in. */
  ORDER: "pipe.order",
  /** `read` and `write` answer how many bytes they have moved. */
  ANSWERS: "pipe.answers",
  /** A small write goes in as a whole. */
  WHOLE: "pipe.whole",
  /** A reader hears of the end when nobody can write any more and nothing is left, and before that all has come out. */
  END: "pipe.end",
  /** Whoever writes hears when nobody can read any more, and not before. */
  UNREAD: "pipe.unread",
  /** A pipe has as much room as it says. */
  ROOM: "pipe.room",
  /** Blocks that somebody has reserved are its own, and it gets them unless a pipe needs one. */
  BLOCKS: "pipe.blocks",
  /** Whoever sleeps is called as soon as there is something for it. */
  WAITS,
  /** A call that does not want to wait never sleeps, and is only turned away when it has to be. */
  TRIES,
  /** In the end nothing is taken by a pipe that nobody has. */
  LEFT: "pipe.left",
} as const
export const PipeMoment = {
  /** A writer slept because there was no room, and a reader because there was nothing. */
  FULL: "pipe.full",
  EMPTY: "pipe.empty",
  EARLY,
  /** It gave its block to somebody else. */
  LENT: "pipe.gave-its-block-back",
  /** Nobody read any more what somebody wanted to write, or what was still in the pipe. */
  UNREAD: "pipe.nobody-reads",
  DROPPED: "pipe.dropped-with-bytes",
  /** The page took back what a process had begun to write or to read. */
  UNDONE: "pipe.undone",
  ...TriesMoment,
} as const
/** The pipe got a block while a writer slept for room. Only a list of orders has to come to it. */
export const GROWN = "pipe.grown-while-one-waits"
/** While somebody copied a long piece in place, another one has read from there. Only the core in Rust and a list come to it. */
export const OVERTAKEN = "pipe.read-while-somebody-copies"
/** The same when somebody has written into an empty pipe before a long write has put in the first of its bytes. */
export const IN_VAIN = "pipe.written-while-somebody-fills-a-block"

export interface Left {
  readonly pipes: number
  readonly files: number
  readonly blocks: number
}
const sum = (numbers: readonly number[]): number => numbers.reduce((all, one) => all + one, 0)

class Story {
  readonly parts: PartRules
  private readonly undertaker: number
  private readonly waits: Waits
  private readonly beginnings: Beginnings
  private readonly room: Room
  private readonly tries: Tries
  /** What stands in the pipe, in the order in which it went in. */
  readonly stream = new Queue<Run>()
  /** Bytes that each writer has put in. */
  private readonly sent: number[]
  /** How many bytes the whole write has that an actor is in. */
  private readonly whole = new Map<number, number>()
  /** What the call that an actor is in has moved so far. */
  private readonly moved = new Map<number, number>()
  /** Who found the pipe empty when its write began, and has put in nothing yet. */
  private readonly foundEmpty = new Set<number>()
  /** What a reader should have got with its last call, and what it says of it. */
  private readonly due = new Map<number, readonly Run[]>()
  private readonly got = new Map<number, Run[]>()
  private readonly closed = new Set<number>()
  /** Who is about to close the end that gives bytes, or has. */
  private readonly leaving = new Set<number>()
  /** Whose call began when nobody could read any more, and who was told so. */
  private readonly tooLate = new Set<number>()
  private readonly told = new Set<number>()
  /** What was in the pipe when it was given up. */
  private lost: readonly Run[] = []
  /** The Workers that have a block on loan for a long write. */
  private readonly borrowers = new Set<number>()
  /** Since somebody asked for blocks, the pipe has had bytes in one, or a long write has had one. */
  private isNeeded = false

  constructor(
    private readonly rules: Rules,
    private readonly plan: PipePlan,
  ) {
    this.parts = new PartRules(rules, pageOf(plan))
    this.waits = new Waits(rules, plan)
    this.tries = new Tries(rules, plan, this.waits)
    this.beginnings = new Beginnings(rules, PipeProperty.ORDER)
    this.room = new Room(rules, PipeProperty.ROOM)
    this.undertaker = undertakerOf(plan)
    this.sent = plan.writes.map(() => 0)
  }
  add(note: Note): void {
    this.parts.add(note)
    this.room.hear(note)
    this.waits.hear(note)
    this.hear(note)
    this.waits.look(note, this.stream.held)
    this.tries.look(note, this.stream.held)
  }
  private hear(note: Note): void {
    if (note.actor === this.undertaker) return this.hearPage(note)
    const { actor, kind, a, b, d } = note
    if (kind === N.RUN) return void this.got.get(actor)?.push({ writer: a, first: b, length: d })
    this.compare(actor)
    switch (kind) {
      case Called.SLEEPS:
        return this.sleeps(actor)
      case N.WRITES:
        return this.begins(note)
      case N.WROTE:
        return this.wrote(note)
      case N.GOT:
        return this.gets(note)
      case N.CLOSES:
        return void this.closed.add(actor)
      case N.LEAVES:
        return void this.leaving.add(actor)
      case N.ASKS:
        this.isNeeded = this.hasFullBlock || this.borrowers.size > 0
        return
      case N.BORROWED:
      case N.REFUSED:
        return this.borrows(note)
      case Saw.HEAD:
        return this.puts(note)
      case Saw.TAIL:
        return this.takes(note)
      case Saw.BLOCK:
        return this.changesBlock(b)
      case Saw.LOAN:
        return this.lends(note)
      case Saw.STATE:
        return void (b === 0 && this.dropped())
    }
  }
  /** It changes the pipe when it undoes something, and when it closes what the process had. */
  private hearPage(note: Note): void {
    const { kind, a, b, step } = note
    const victim = this.plan.ends!
    switch (kind) {
      case N.BURIES:
        this.closed.add(victim)
        return void this.leaving.add(victim)
      case N.BURIED:
        this.beginnings.end(step)
        return this.parts.buried(victim)
      case Saw.HEAD:
        this.rules.sometimes(PipeMoment.UNDONE)
        if (this.beginnings.isTakenBack(note)) return
        this.sent[victim]! -= a - b
        return void this.stream.takeLast(a - b)
      case Saw.TAIL:
        this.rules.sometimes(PipeMoment.UNDONE)
        if (this.waits.isWriter(victim)) return this.beginnings.takeBack(note)
        // Only the last step of a long read, which takes several.
        this.stream.takeBack(this.due.get(victim) ?? [], a - b)
        return void this.due.delete(victim)
      case Saw.BLOCK:
        return this.changesBlock(b)
      case Saw.LOAN:
        return this.lends(note)
      case Saw.STATE:
        return b === 0 ? this.dropped() : this.stream.takeBack(this.lost)
    }
  }
  private get hasFullBlock(): boolean {
    return this.waits.block !== NONE && this.stream.held > 0
  }
  private begins({ actor, b }: Note): void {
    this.whole.set(actor, b)
    if (this.stream.held === 0) this.foundEmpty.add(actor)
    if (this.waits.isUnread) this.tooLate.add(actor)
  }
  private sleeps(actor: number): void {
    if (this.waits.isWriter(actor)) return this.rules.sometimes(PipeMoment.FULL)
    this.rules.sometimes(PipeMoment.EMPTY)
    const moved = this.moved.get(actor) ?? 0
    this.rules.always(
      PipeProperty.WAITS,
      moved === 0,
      "a reader sleeps although it has bytes for its program",
      `actor ${actor}, with ${moved} bytes`,
    )
  }
  private move(actor: number, bytes: number): void {
    this.moved.set(actor, (this.moved.get(actor) ?? 0) + bytes)
    this.isNeeded ||= this.hasFullBlock
  }
  private puts(note: Note): void {
    if (this.beginnings.isFollowing(note)) return
    const { actor, a, b, step } = note
    const [bytes, wanted] = [b - a, this.whole.get(actor)!]
    const isInVain = this.foundEmpty.delete(actor) && this.stream.held > 0 && wanted > ONE_STEP
    if (isInVain) this.rules.sometimes(IN_VAIN)
    this.stream.put([{ writer: actor, first: this.sent[actor]!, length: bytes }])
    this.sent[actor]! += bytes
    this.move(actor, bytes)
    this.rules.always(
      PipeProperty.WHOLE,
      wanted > PIPE_BUF || bytes === wanted,
      "only a part of a small write went in at once",
      `${bytes} of ${wanted} bytes from actor ${actor} at step ${step}`,
    )
  }
  private takes(note: Note): void {
    const { actor, a, b } = note
    if (this.waits.isWriter(actor)) return this.beginnings.begin(note, this.stream.held)
    if (this.isOvertaken(note)) this.rules.sometimes(OVERTAKEN)
    this.due.set(actor, (this.due.get(actor) ?? []).concat(this.stream.take(b - a)))
    this.move(actor, b - a)
  }
  /** It wanted more than one step brings and more is there, so it has copied that already, and in vain. */
  private isOvertaken({ actor, a, b }: Note): boolean {
    const { plan, stream } = this
    const most = plan.reads[actor - readerOf(plan, 0)]
    if (most === undefined || b - a !== ONE_STEP || !hasBegun(plan, actor)) return false
    return Math.min(most - (this.moved.get(actor) ?? 0), stream.held) > ONE_STEP
  }
  private answers({ actor, a, step }: Note, isAnswer: boolean): void {
    const moved = this.moved.get(actor) ?? 0
    this.moved.delete(actor)
    const isTurnedAway = a === -Errno.AGAIN && isTrying(this.plan, actor)
    this.rules.always(
      PipeProperty.ANSWERS,
      isTurnedAway ? moved === 0 : isAnswer && a === moved,
      "a call did not say how many bytes it has moved",
      `actor ${actor} was told ${a} at step ${step}, and it was ${moved}`,
    )
  }
  private wrote(note: Note): void {
    const { actor, a, step } = note
    this.rules.always(
      PipeProperty.LEFT,
      !this.borrowers.has(actor),
      "a write is over, and its Worker still has a block for it",
      `actor ${actor} at step ${step}`,
    )
    if (a === -Errno.AGAIN) this.tries.hasNoRoom(note, this.whole.get(actor)!)
    const isBroken = a === -Errno.PIPE
    this.rules.always(
      PipeProperty.UNREAD,
      isBroken ? this.leaving.size === processesOf(this.plan) : !this.tooLate.has(actor),
      isBroken
        ? "a writer was told that nobody reads, and somebody still can"
        : "a writer was not told that nobody can read any more",
      `actor ${actor} was told ${a} at step ${step}`,
    )
    if (!isBroken) return this.answers(note, a > 0)
    this.told.add(actor)
    this.rules.sometimes(PipeMoment.UNREAD)
    this.answers({ ...note, a: 0 }, true)
  }
  /** Nobody has the pipe any more, and what is left in it goes with it. */
  private dropped(): void {
    const all = processesOf(this.plan)
    const { held } = this.stream
    // Whoever has read until the end keeps its descriptor for a moment longer.
    this.rules.always(
      PipeProperty.END,
      this.closed.size === all && (held === 0 || this.leaving.size === all),
      "the pipe was given up while somebody could still use it",
      `${this.closed.size} of ${all} will not write any more, ${this.leaving.size} will not read, and ${held} bytes were left`,
    )
    if (held > 0) this.rules.sometimes(PipeMoment.DROPPED)
    this.lost = this.stream.take(held)
  }
  private gets(note: Note): void {
    const { actor, a } = note
    const isOver = this.closed.size === processesOf(this.plan)
    if (a === -Errno.AGAIN) this.tries.hasNothing(note, isOver)
    this.answers(note, a >= 0)
    if (a < 0) return
    if (a > 0) return void this.got.set(actor, [])
    const [open, { held }] = [processesOf(this.plan) - this.closed.size, this.stream]
    this.rules.always(
      PipeProperty.END,
      open === 0 && held === 0,
      open > 0
        ? "a reader heard of the end too early"
        : "a reader heard of the end, and not all was read",
      `${open} can still write, and ${held} bytes are left`,
    )
  }
  /** Once a reader does something else, it has told all that it got. */
  private compare(actor: number): void {
    const got = this.got.get(actor)
    if (got === undefined) return
    const [should, has] = [joined(this.due.get(actor) ?? []), joined(got)].map(textOf)
    this.due.delete(actor)
    this.got.delete(actor)
    this.rules.always(
      PipeProperty.ORDER,
      should === has,
      "a reader got other bytes than were written there",
      `actor ${actor} got ${has} instead of ${should}`,
    )
  }
  private changesBlock(block: number): void {
    this.isNeeded ||= this.hasFullBlock
    if (block === NONE) return this.rules.sometimes(PipeMoment.LENT)
    if (this.waits.hasSleepingWriter) this.rules.sometimes(GROWN)
  }
  private lends({ a: before, b: now }: Note): void {
    this.borrowers.delete(before)
    if (now === NOBODY) return
    this.borrowers.add(now)
    this.isNeeded = true
  }
  private borrows({ kind, a: changed, step }: Note): void {
    const isGiven = kind === N.BORROWED
    const isRight = isGiven ? changed === 0 : this.plan.free === 0 || this.isNeeded
    this.rules.always(
      PipeProperty.BLOCKS,
      isRight,
      isGiven
        ? "somebody else wrote into reserved blocks"
        : "blocks were refused that nobody needs",
      `at step ${step}, ${changed} bytes`,
    )
  }
  end(): void {
    for (const actor of Array.from(this.got.keys())) this.compare(actor)
    const [sent, planned] = [this.sent, this.plan.writes.map(sum)]
    const isAll = sent.every(
      (bytes, writer) =>
        bytes === planned[writer] || this.told.has(writer) || writer === this.plan.ends,
    )
    this.rules.always(
      PipeProperty.END,
      this.stream.held === 0 && isAll,
      "not all bytes went through the pipe",
      `${sent.join(" and ")} of ${planned.join(" and ")} went in, and ${this.stream.held} are left`,
    )
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: PipePlan,
  memory: SharedArrayBuffer,
  left: Left,
): void {
  const story = new Story(rules, plan)
  for (const note of notes) story.add(note)
  story.end()
  const { pipes, files, blocks } = left
  rules.always(
    PipeProperty.LEFT,
    pipes === 0 && files === 0 && blocks === 0,
    "something is still taken by a pipe that nobody has",
    `${pipes} pipes, ${files} files and ${blocks} blocks`,
  )
  story.parts.end(memory)
}
