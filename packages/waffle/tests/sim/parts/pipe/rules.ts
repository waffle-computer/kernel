/**
 * What comes out of a pipe, compared with what went in. The simulator sees where each call has put its bytes and from where another
 * one has taken them, so any number of writers and readers can be compared byte by byte.
 */
import { NONE, PIPE_BUF } from "../../../kernel/core.ts"
import { NOBODY } from "../../lock/owners.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { joined, Queue, type Run, textOf } from "../runs.ts"
import { actorsOf, N, type PipePlan, Saw } from "./plan.ts"
import { Waits, WAITS } from "./waits.ts"

export const PipeProperty = {
  /** Every byte comes out once, in the order in which it went in. */
  ORDER: "pipe.order",
  /** `read` and `write` answer how many bytes they have moved. */
  ANSWERS: "pipe.answers",
  /** A small write goes in as a whole. */
  WHOLE: "pipe.whole",
  /** A reader hears of the end when nobody can write any more and nothing is left, and before that all has come out. */
  END: "pipe.end",
  /** Blocks that somebody has reserved are its own, and it gets them unless a pipe needs one. */
  BLOCKS: "pipe.blocks",
  /** Whoever sleeps is called as soon as there is something for it. */
  WAITS,
  /** In the end nothing is taken by a pipe that nobody has. */
  LEFT: "pipe.left",
} as const
export const PipeMoment = {
  /** A writer slept because there was no room, and a reader because there was nothing. */
  FULL: "pipe.full",
  EMPTY: "pipe.empty",
  /** It gave its block to somebody else. */
  LENT: "pipe.gave-its-block-back",
} as const
/** An empty pipe went on where its ring begins, for a long write. Only the core in Rust does that. */
export const BEGAN_ANEW = "pipe.began-anew"
/** The pipe got a block while a writer slept for room. Only a list of orders has to come to it. */
export const GROWN = "pipe.grown-while-one-waits"

export interface Left {
  readonly pipes: number
  readonly files: number
  readonly blocks: number
}
const sum = (numbers: readonly number[]): number => numbers.reduce((all, one) => all + one, 0)

class Story {
  readonly parts: PartRules
  private readonly waits: Waits
  /** What stands in the pipe, in the order in which it went in. */
  readonly stream = new Queue()
  /** Bytes that each writer has put in. */
  private readonly sent: number[]
  /** How many bytes the whole write has that an actor is in. */
  private readonly whole = new Map<number, number>()
  /** What the call that an actor is in has moved so far. */
  private readonly moved = new Map<number, number>()
  /** What a reader should have got with its last call, and what it says of it. */
  private readonly due = new Map<number, readonly Run[]>()
  private readonly got = new Map<number, Run[]>()
  private readonly closed = new Set<number>()
  /** By how much a writer has moved the end that is read, until it moves its own by as much. */
  private ahead = 0
  /** Since somebody asked for blocks, the pipe has had bytes in one. */
  private isNeeded = false

  constructor(
    private readonly rules: Rules,
    private readonly plan: PipePlan,
  ) {
    this.parts = new PartRules(rules, NOBODY)
    this.waits = new Waits(rules, plan)
    this.sent = plan.writes.map(() => 0)
  }
  add(note: Note): void {
    this.parts.add(note)
    this.waits.hear(note)
    this.hear(note)
    this.waits.look(note, this.stream.held)
  }
  private hear(note: Note): void {
    const { actor, kind, a, b, d } = note
    if (kind === N.RUN) return void this.got.get(actor)?.push({ writer: a, first: b, length: d })
    this.compare(actor)
    switch (kind) {
      case Called.SLEEPS:
        return this.sleeps(actor)
      case N.WRITES:
        return void this.whole.set(actor, b)
      case N.WROTE:
        return this.answers(note, a > 0)
      case N.GOT:
        return this.gets(note)
      case N.CLOSES:
        return void this.closed.add(actor)
      case N.ASKS:
        this.isNeeded = this.hasFullBlock
        return
      case N.BORROWED:
      case N.REFUSED:
        return this.borrows(note)
      case Saw.HEAD:
        return this.ahead === 0 ? this.puts(note) : this.follows(note)
      case Saw.TAIL:
        return this.waits.isWriter(actor) ? this.beginsAnew(note) : this.takes(note)
      case Saw.BLOCK:
        return this.changesBlock(b)
    }
  }
  private get hasFullBlock(): boolean {
    return this.waits.block !== NONE && this.stream.held > 0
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
  private puts({ actor, a, b, step }: Note): void {
    const [bytes, wanted] = [b - a, this.whole.get(actor)!]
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
  private takes({ actor, a, b }: Note): void {
    this.due.set(actor, (this.due.get(actor) ?? []).concat(this.stream.take(b - a)))
    this.move(actor, b - a)
  }
  /** Both ends of an empty pipe move on together. No byte goes in or out with that. */
  private beginsAnew({ actor, a, b, step }: Note): void {
    this.rules.always(
      PipeProperty.ORDER,
      this.stream.held === 0,
      "a writer left out bytes that nobody had read",
      `actor ${actor} at step ${step}, with ${this.stream.held} bytes in the pipe`,
    )
    this.ahead = b - a
  }
  private follows({ actor, a, b, step }: Note): void {
    this.rules.always(
      PipeProperty.ORDER,
      b - a === this.ahead,
      "only one end of an empty pipe moved on",
      `actor ${actor} moved the other one by ${b - a} of ${this.ahead} bytes at step ${step}`,
    )
    this.ahead = 0
    this.rules.sometimes(BEGAN_ANEW)
  }
  private answers({ actor, a, step }: Note, isAnswer: boolean): void {
    const moved = this.moved.get(actor) ?? 0
    this.moved.delete(actor)
    this.rules.always(
      PipeProperty.ANSWERS,
      isAnswer && a === moved,
      "a call did not say how many bytes it has moved",
      `actor ${actor} was told ${a} at step ${step}, and it was ${moved}`,
    )
  }
  private gets(note: Note): void {
    const { actor, a } = note
    this.answers(note, a >= 0)
    if (a > 0) return void this.got.set(actor, [])
    const [open, { held }] = [actorsOf(this.plan) - this.closed.size, this.stream]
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
    this.rules.always(
      PipeProperty.END,
      this.stream.held === 0 && sent.join() === planned.join(),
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
