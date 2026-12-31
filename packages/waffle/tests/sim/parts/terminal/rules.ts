/**
 * What happened at the terminal, by its own row. The simulator sees each change of it, and at which position it puts or takes
 * bytes. From that follows which bytes the page and the reader have to get.
 */
import { IS_RETIRED } from "../../../../kernel/tables/store.ts"
import { Master } from "../../../../kernel/tables/terminal.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { joined, type Run, textOf } from "../runs.ts"
import { wakeWordOf } from "../tables.ts"
import { Changed, type Move } from "./changed.ts"
import { CALLS, Ends } from "./ends.ts"
import { Input } from "./input.ts"
import { TerminalKnown } from "./known.ts"
import { News } from "./news.ts"
import { Output } from "./output.ts"
import {
  actorFor,
  Asks,
  dropsInput,
  dropsOutput,
  FIRST_PROGRAM,
  Key,
  N,
  PAGE,
  programsOf,
  Saw,
  setsMode,
  sizeOf,
  type TerminalPlan,
} from "./plan.ts"
import {
  DROPPED_IN_READ,
  DROPPED_WHEN_SHUT,
  SEEN_FIRST,
  SHOWN_LATE,
  TerminalMoment,
  TerminalProperty,
  TOLD_LATER,
} from "./properties.ts"
import { Reader } from "./reader.ts"
import { Room } from "./room.ts"
import { FIRST_SIZE } from "./tables.ts"

const { ANSWERS, ECHO, FRONT, GOES_ON, INPUT, LEFT, ROW, SCREEN, SETTINGS, STOPS, TURNS } =
  TerminalProperty

/** What an actor has asked the terminal for, until it gives the lock back. */
interface Call {
  readonly note: Note
  /** Nothing of the row has changed since then. */
  isNew: boolean
  /** It has thrown the input away that it was asked to. */
  hasDropped: boolean
}
const MOVES: ReadonlySet<number> = new Set([
  Saw.RAW,
  Saw.OUT,
  Saw.READ,
  Saw.EDIT,
  Saw.FLOW,
  Saw.FLAGS,
  Saw.FRONT,
  Saw.MASTER,
])

class Story {
  readonly parts: PartRules
  private readonly input: Input
  private readonly output: Output
  private readonly ends: Ends
  private readonly reader: Reader
  private readonly news: News
  private readonly room: Room
  private readonly calls = new Map<number, Call>()
  /** The last call of each actor, also when it has given the lock back since. */
  private readonly begun = new Map<number, Note>()
  /** Whoever has printed something that counts, and has done nothing since. The page hears of that next. */
  private printer = NOBODY
  /** That one has ended there, so the page has not heard of it. */
  private isUntold = false
  /** What the one who has the lock has changed and may still undo: words of the row, and which processes are stopped. */
  private moves = new Map<Saw, Move>()
  private stops: Note[] = []
  /** Since when somebody looks at what was typed. When it ends before that counts, the next one looks at the same keys. */
  private looksSince: number | undefined
  /** What the page and the reader should have got, call by call, and what they say of the last one. */
  private readonly due = new Map<number, (readonly Run[])[]>()
  private readonly got = new Map<number, Run[]>()
  /** What stands in the row in the end, by what the page has read there. */
  private readonly last = new Map<number, Note>()

  private isInRust = false
  /** The settings that there may be. While the shell asks for new ones, it is either. */
  private modes: readonly number[]

  constructor(
    private readonly rules: Rules,
    private readonly plan: TerminalPlan,
    front: number,
  ) {
    this.parts = new PartRules(rules, PAGE)
    this.modes = [plan.mode]
    this.input = new Input(rules, plan)
    this.output = new Output(rules, plan)
    this.ends = new Ends(rules, plan, front)
    this.reader = new Reader(rules)
    this.news = new News(rules, plan.writers.length)
    this.room = new Room(rules)
  }
  add(note: Note): void {
    const { actor, kind, a, b, d } = note
    const { owners } = this.parts.lock
    const { holder } = owners
    this.room.add(note)
    this.news.add(note)
    // The rules of the lock must not take this for something that it does.
    if (kind === N.TOLD) return this.parts.lock.leaves(note)
    this.parts.add(note)
    this.tells(note)
    if (owners.holder !== holder) this.changesHands(holder)
    if (kind === N.RUN) return void this.got.get(actor)?.push({ writer: a, first: b, length: d })
    this.compare(actor)
    this.ends.add(note)
    if (CALLS.has(kind)) this.begins(note)
    if (kind === N.AGAIN) this.triesAgain(this.begun.get(actor)!)
    if (MOVES.has(kind)) return this.moved(note)
    this.happens(note)
  }
  private begins(note: Note): void {
    this.begun.set(note.actor, note)
    this.calls.set(note.actor, { note, isNew: true, hasDropped: false })
    if (note.kind !== N.READS) return
    this.news.tries(note, this.reader.hasLimit)
    this.reader.tries(note, this.modes, this.input.isReady)
  }
  private triesAgain(call: Note): void {
    if (call.kind === N.READS) this.reader.triesAgain()
    this.begins(call)
  }
  private tells({ actor, kind }: Note): void {
    if (kind === Saw.SHOWN && this.isUntold) {
      this.rules.sometimes(TOLD_LATER)
      this.isUntold = false
    }
    if (actor !== this.printer) return
    this.isUntold = kind === Happened.DIED
    this.printer = NOBODY
  }
  private changesHands(before: number): void {
    this.news.unlocks(before)
    if (this.calls.get(before)?.note.kind === N.READS) {
      const { isReady } = this.input
      this.reader.looked(isReady)
      const isDue = isReady && !this.input.isShortOf(this.reader.needs)
      if (!this.ends.isStopped(before - FIRST_PROGRAM)) this.news.waits(isDue)
    }
    this.calls.delete(before)
    this.output.begins()
  }
  private happens(note: Note): void {
    const { actor, kind, a, b, step } = note
    switch (kind) {
      case N.WROTE:
        return this.output.answers(actor - FIRST_PROGRAM, a, step)
      case N.LEAVES:
        return this.output.passesOn(actor - FIRST_PROGRAM)
      case N.IN_RUST:
        this.isInRust = true
        return
      case N.FAILED:
        return this.fails(note)
      case Happened.DIED:
        return this.passesOn(actor - FIRST_PROGRAM)
      case Seen.MARK:
        // The page has ended its process, although the Worker may still run for a while.
        return b === IS_RETIRED ? this.passesOn(a - 1) : undefined
      case N.BURIED:
        return this.parts.buried(actorFor(a))
      case N.SHOWS:
        if (this.ends.hasLeft) this.rules.sometimes(SHOWN_LATE)
        return void this.got.set(actor, [])
      case N.GOT:
        this.reader.gets(note, this.ends.isShut)
        return void this.got.set(actor, [])
      case N.READ_ENDS:
        return this.reader.gets(note, this.ends.isShut)
      case N.ASKS:
      case N.HAS:
        return this.sets(note)
      case N.SIZE:
      case N.MODE:
      case N.FRONT:
        return void this.last.set(kind, note)
      case N.SHUTS:
        // Otherwise the page shuts it early, and gets nothing more.
        if (this.last.size > 0) this.isComplete()
        return
      case N.GIVES_UP:
        return this.givesUp()
      case Called.SLEEPS:
        this.sleepsFor(note)
        return this.sleeps(actor - FIRST_PROGRAM)
      case Saw.STOPPED:
        return void this.stops.push(note)
      case Saw.TYPED:
        return this.input.types(b)
      case Saw.TAIL:
        return this.takes(note)
      case Saw.SHOWN:
        return this.output.letsSee(b)
      case Saw.WHOLE:
        return this.whole(note)
    }
  }
  private sleepsFor({ actor, a: word, step }: Note): void {
    if (actor === PAGE) return
    this.rules.always(
      TerminalProperty.OWN_WORD,
      word === wakeWordOf({ worker: actor - FIRST_PROGRAM }),
      "a program sleeps for a word with which nobody calls it",
      `${actor} for ${word} at step ${step}`,
    )
  }
  private sets({ kind, a: mode, b: what }: Note): void {
    if (kind === N.HAS && dropsInput(what, mode) && this.reader.wantsMore)
      this.rules.sometimes(DROPPED_IN_READ)
    if (!setsMode(what)) return
    this.modes = kind === N.HAS ? [mode] : this.modes.concat(mode)
    this.reader.settings(this.modes)
  }
  /** Only a reader is told 0. */
  private fails({ a: answer, step, at }: Note): void {
    if (this.isInRust || answer !== 0 || this.ends.isShut || !this.reader.isRobbed(at)) return
    this.rules.sometimes(TerminalKnown.END_OF_DROPPED_INPUT)
    this.ends.excuse(step)
  }
  private passesOn(writer: number): void {
    if (this.output.writes === writer) this.rules.sometimes(TerminalMoment.BROKEN)
    this.output.passesOn(writer)
  }
  private sleeps(program: number): void {
    if (this.isReader(program) && !this.ends.isStopped(program)) this.reader.waits()
    if (program < 0 || this.output.writes === NOBODY || program >= this.plan.writers.length) return
    const isOwn = this.output.writes === program
    this.rules.sometimes(isOwn ? TerminalMoment.FULL : TerminalMoment.WAITED)
  }

  // The row

  private moved({ actor, kind, a, b, step }: Note): void {
    const what: Saw = kind
    const { holder } = this.parts.lock.owners
    this.rules.always(
      ROW,
      actor === holder,
      "somebody changed the terminal without the lock",
      `${Saw[what]} by actor ${actor} at step ${step}, and ${holder} had it`,
    )
    this.moves.set(what, [this.moves.get(what)?.[0] ?? a, b])
    if (what === Saw.RAW) this.looksSince ??= step
  }
  /** All that was changed since the last time counts from here on. */
  private whole({ actor, step, at }: Note): void {
    const { moves, stops } = this
    const change = new Changed(actor, step, at, moves)
    this.moves = new Map()
    this.stops = []
    const wasReady = this.input.isReady
    if (moves.size > 0) this.changes(change)
    this.hears(change, wasReady)
    // Whoever undoes half a change may stop a program again that this one had let go on. Then nothing has happened.
    const last = new Map(stops.map(({ a: slot, b: signal }) => [slot, signal]))
    for (const [slot, signal] of last)
      if (signal !== this.ends.stoppedWith(slot)) this.stop(slot, signal, step)
  }
  /** Whatever has changed: there is something for the reader now, or there was and it is gone. */
  private hears(change: Changed, wasReady: boolean): void {
    const isGone = change.now(Saw.READ) !== undefined
    if (isGone) this.news.forgets(change)
    const isOver = change.now(Saw.MASTER) === Number(Master.NOBODY)
    const isNew = !wasReady || isGone || change.by(Saw.EDIT) > 0
    if (isOver || (this.input.isReady && isNew)) this.news.comes(change.actor)
  }
  private stop(slot: number, signal: number, step: number): void {
    const program = this.ends.stop(slot, signal, step)
    if (signal === 0) return
    this.passesOn(program)
    if (!this.isReader(program)) return
    this.reader.stops()
    this.news.endsWait({ step })
  }
  private changes(change: Changed): void {
    const call = this.calls.get(change.actor)
    const { kind, a } = call?.note ?? {}
    if (change.isUndone) return this.rules.sometimes(TerminalMoment.UNDONE)
    if (change.now(Saw.MASTER) === (Master.NOBODY as number)) return this.hangsUp(change)
    if (change.by(Saw.OUT) !== 0) this.printer = change.actor
    const isNew = call?.isNew === true
    if (call) call.isNew = false
    this.settings(change, call?.note)
    if (kind === N.WRITES && change.by(Saw.OUT) !== 0) {
      this.isInFront(change, !this.plan.holdsBack, change.step)
      return this.output.prints(change.actor - FIRST_PROGRAM, change)
    }
    if (kind === N.READS && isNew && change.by(Saw.READ) !== 0) {
      this.isInFront(change, false, this.reader.since)
      this.reader.takes(this.input.isWhole, !this.isInRust)
      return this.owes(change.actor, this.input.read(change, a!))
    }
    this.looks(change, call)
  }
  /** Some time after the page has shut the terminal, somebody sees to that. Until then all goes on as before. */
  private hangsUp(change: Changed): void {
    this.looksSince = undefined
    this.settings(change, undefined)
    this.input.hangsUp(change)
    this.output.hangsUp(change)
  }
  /** Each part of a `write` asks who is in front, and a `read` only when it begins. */
  private isInFront(change: Changed, isForAll: boolean, since: number): void {
    this.rules.always(
      FRONT,
      isForAll || this.ends.wasInFront(change.actor - FIRST_PROGRAM, since),
      "a program reads or prints, and it is not in front",
      change.where,
    )
  }
  private settings(change: Changed, call: Note | undefined): void {
    const [flags, front] = [change.now(Saw.FLAGS), change.now(Saw.FRONT)]
    const what: Asks | undefined = call?.kind === N.ASKS ? call.b : undefined
    if (flags !== undefined) {
      this.rules.always(
        SETTINGS,
        what !== undefined && setsMode(what),
        "the settings changed, and nobody has asked for that",
        change.where,
      )
      this.rules.always(
        TURNS,
        what !== Asks.FRESH || this.output.writes === NOBODY,
        "settings that wait for the output have come in the middle of a call",
        change.where,
      )
      this.input.settings(flags)
    }
    if (front === undefined) return
    this.rules.always(
      SETTINGS,
      what === Asks.GROUP || (front === 0 && this.ends.isLeft),
      "another group is in front, and nobody has asked for that",
      change.where,
    )
    this.ends.comesToFront(front, change.step)
  }
  private owes(actor: number, runs: readonly Run[]): void {
    this.due.set(actor, (this.due.get(actor) ?? []).concat([runs]))
  }
  /** The terminal has looked at what was typed, or somebody has thrown it away. */
  private looks(change: Changed, call: Call | undefined): void {
    const { input, output, ends, rules, looksSince: since = change.step } = this
    if (change.now(Saw.RAW) !== undefined) this.looksSince = undefined
    const { isShown } = input
    const isAsked = call !== undefined && this.mayDrop(call)
    const keys = input.look(change, {
      isAsked,
      hasRoomFor: (some) => output.hasRoomFor(some, isShown),
    })
    if (change.by(Saw.EDIT) > 0) this.reader.comes()
    if (change.now(Saw.READ) !== undefined) this.reader.drops()
    // What a key that interrupts throws away is not yet what the shell has asked for.
    if (isAsked && change.now(Saw.READ) !== undefined && !input.isInterruptNext)
      call.hasDropped = true
    const view = { isShown, isInterrupted: input.isInterruptNext }
    const wrong = output.shows(change, keys, view)
    rules.always(ECHO, wrong?.property !== ECHO, wrong?.cause ?? "", change.where)
    rules.always(STOPS, wrong?.property !== STOPS, wrong?.cause ?? "", change.where)
    if (wrong !== undefined || !keys.includes(Key.INTERRUPT)) return
    if (isAsked) rules.sometimes(SEEN_FIRST)
    ends.interrupt(since, change.step)
    input.interrupted(change)
  }
  private mayDrop({ note: { kind, a, b }, hasDropped }: Call): boolean {
    return kind === N.ASKS && dropsInput(b, a) && !hasDropped
  }

  // Whoever takes something out

  private takes({ actor, a, b, step }: Note): void {
    const runs = this.output.leaves(b - a, step)
    // The page takes what it shows without the lock. With the lock it looks at keys, as others do.
    const isShown = actor === PAGE && this.parts.lock.owners.holder !== PAGE
    if (isShown) return this.owes(actor, runs)
    const call = this.calls.get(actor)?.note
    this.rules.sometimes(TerminalMoment.FLUSHED)
    if (this.ends.isShut) this.rules.sometimes(DROPPED_WHEN_SHUT)
    this.rules.always(
      SCREEN,
      (call?.kind === N.ASKS && dropsOutput(call.b, call.a)) || this.hasNoRoomToInterrupt(),
      "output was thrown away, and nobody has asked for that",
      `${b - a} bytes by actor ${actor} at step ${step}`,
    )
  }
  /** The key that interrupts does not wait for room. What nobody has seen goes away for it. */
  private hasNoRoomToInterrupt(): boolean {
    const { input, output } = this
    return input.isInterruptNext && !output.hasRoomFor([Key.INTERRUPT], input.isShown)
  }
  /** Once somebody does something else, it has told all that it got. */
  private compare(actor: number): void {
    const got = this.got.get(actor)
    if (got === undefined) return
    this.got.delete(actor)
    const due = this.due.get(actor) ?? []
    // The page may take a long output in several bites, and shows them together. A reader says of each step what it got.
    const taken = due.splice(0, actor === PAGE ? due.length : 1)
    const [should, has] = [joined(taken.flat()), joined(got)].map(textOf)
    this.rules.always(
      actor === PAGE ? SCREEN : INPUT,
      taken.length > 0 && should === has,
      actor === PAGE ? "the page shows other bytes than it should" : "the reader got other bytes",
      `${has} instead of ${should}`,
    )
  }

  // The end

  /** Long after everything that was planned, somebody still runs. */
  private givesUp(): void {
    this.rules.always(SCREEN, !this.output.isWaiting, "the page never heard of what there is")
    const programs = Array.from({ length: programsOf(this.plan) }, (_, program) => program)
    const left = programs.filter((program) => !this.ends.isOver(program))
    const wrong = left.find((program) => this.whyNot(program) !== undefined)
    this.rules.always(
      GOES_ON,
      left.length > 0 && wrong === undefined,
      "somebody waits, and nothing is in its way",
      wrong === undefined ? "all programs are over" : `program ${wrong}: ${this.whyNot(wrong)}`,
    )
  }
  /** Why it should have gone on. */
  private whyNot(program: number): string | undefined {
    const { ends, output } = this
    if (ends.isStopped(program)) return "it is stopped"
    if (this.isReader(program)) return this.whyNotRead()
    return output.isStopped ? undefined : `it still has ${output.unprinted(program)} bytes`
  }
  private isReader(program: number): boolean {
    return this.plan.reads && program === this.plan.writers.length
  }
  private whyNotRead(): string | undefined {
    const { input } = this
    if (input.isReady) return "there is something to read"
    if (input.unseen > 0) return `the terminal has not looked at ${input.unseen} keys`
    return this.reader.keeps ? "its call has got keys, and its time is over" : undefined
  }
  /** Everybody has left the terminal, and nobody has shut it before. */
  private isComplete(): void {
    const { rules, plan, ends, input, output } = this
    // The page looks until the last program has left. What is typed after that may show or not.
    const isLeft = output.isLeftSince(ends.usedUntil)
    rules.always(SCREEN, !isLeft, "the page never got all that was printed or typed")
    rules.always(GOES_ON, input.unseen === 0, "typed keys were never looked at", `${input.unseen}`)
    const [size, mode, front] = [N.SIZE, N.MODE, N.FRONT].map((kind) => this.last.get(kind)!)
    const asked = plan.sizes.length === 0 ? FIRST_SIZE : sizeOf(plan.sizes.length - 1)
    const isRight = this.modes.includes(mode!.a) && front!.a === 0
    rules.always(
      SETTINGS,
      isRight && size!.a === asked[0] && size!.b === asked[1],
      "something else stands in the row than was asked for last",
      `${size!.a} rows, ${size!.b} columns, mode ${mode!.a} and group ${front!.a}, not ${asked.join(" and ")}, mode ${this.modes.join(" or ")} and no group`,
    )
  }
  end(): void {
    const { rules, plan, ends, output, due } = this
    for (const actor of Array.from(this.got.keys())) this.compare(actor)
    ends.end()
    const isSilent = (actor: number): boolean =>
      due.get(actor)!.length > 0 && (actor === PAGE || ends.isThrough(actor - FIRST_PROGRAM))
    rules.always(
      ANSWERS,
      !Array.from(due.keys()).some(isSilent),
      "somebody took bytes and did not say so",
    )
    const done = plan.writers.findIndex((_, i) => ends.isDone(i) && output.unprinted(i) > 0)
    rules.always(SCREEN, done < 0, "a writer is through and has not printed all", `writer ${done}`)
  }
}

/** What is left in the kernel's tables, by the name of the table. */
export type Left = Readonly<Record<string, number>>
export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: TerminalPlan,
  memory: SharedArrayBuffer,
  { front, left, wrong }: { front: number; left: Left; wrong: readonly string[] },
): void {
  const story = new Story(rules, plan, front)
  for (const note of notes) story.add(note)
  story.end()
  const what = Object.entries(left).filter(([, count]) => count !== 0)
  rules.always(LEFT, what.length === 0, "something is left of the terminal", what.join(", "))
  story.parts.end(memory, wrong)
}
