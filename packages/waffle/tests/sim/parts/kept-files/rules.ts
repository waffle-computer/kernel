/**
 * A call has one open file from its beginning to its end, whatever the descriptor stands for by then. That file is open for as long
 * as the call needs it, and no longer. The rules know what the descriptor stands for from the thread that changes it, and which
 * pipe a call was at from what the simulator saw.
 */
import { Errno } from "../../../../kernel/tables/layout.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Seen } from "../../lock/watch.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { joined, Queue, type Run, textOf } from "../runs.ts"
import { CALLER, HELPER, type KeptPlan, N, PARTNER, PIPES, Place, Saw } from "./plan.ts"

export const KeptProperty = {
  /** All bytes of a call go through the pipe that the descriptor stood for when it began. */
  ONE_FILE: "kept-files.one-file",
  /** Calls answer what they did, and every byte comes out once and in order. */
  ANSWERS: "kept-files.answers",
  /** The other process hears that nobody has the far end any more, and only when a descriptor or a call no longer has it. */
  END: "kept-files.end",
  /** A thread that sleeps in its call is called when the other one ends the process, and leaves then. */
  TOLD: "kept-files.told",
  /** In the end nothing is taken by a pipe that nobody has. */
  LEFT: "kept-files.left",
} as const
export const KeptMoment = {
  /** The descriptor stood for something else already, and the call went on with its bytes. */
  WENT_ON: "kept-files.went-on-with-its-file",
  /** A call found nothing at its descriptor. */
  NOWHERE: "kept-files.closed-before-a-call",
  /** A thread was told to leave while it slept in a call. */
  TOLD: "kept-files.left-in-a-call",
} as const

interface Left {
  readonly pipes: number
  readonly files: number
}
/** A call of the first thread. */
interface Call {
  readonly wanted: number
  /** What its descriptor can have stood for when it looked. */
  readonly places: Set<Place>
  /** It has looked: it keeps that file, or it sleeps, or it has moved bytes. Giving the lock back says nothing, because a call in Rust that
   * finds the lock taken waits for it in TypeScript, gives it back, and only then begins. */
  isDecided: boolean
  moved: number
}

class Story {
  readonly parts: PartRules
  readonly streams = Array.from({ length: PIPES }, () => new Queue())
  /** Bytes that each writer has put in. One of the two pipes gets only those of its own writer when the other process writes. */
  private readonly sent = new Map<number, number>()
  /** What each reader should have got, and what it says of it. */
  private readonly due = new Map<number, readonly Run[]>()
  private readonly got = new Map<number, Run[]>()
  private place = Place.FIRST
  /** What the descriptor is about to stand for. */
  private next: Place | undefined
  private call: Call | undefined
  /** The word at which the first thread sleeps in its call. */
  private asleep: { readonly address: number; isBeforeTheEnd: boolean } | undefined
  /** The other thread has ended the process and called the first one out of its sleep. It has to leave now. */
  private isToLeave = false
  private readonly left = new Set<number>()
  /** Pipes that the other process has let go of, or is about to. */
  private readonly closed = new Set<number>()
  /** Pipes that somebody surely had when the other process last gave the lock back. */
  private had: readonly number[] = []

  constructor(
    private readonly rules: Rules,
    private readonly plan: KeptPlan,
  ) {
    this.parts = new PartRules(rules, NOBODY)
  }
  add(note: Note): void {
    this.parts.add(note)
    const { actor, kind, a, b, d } = note
    if (actor === CALLER) this.goesOn(note)
    if (kind === N.RUN) return void this.got.get(actor)?.push({ writer: a, first: b, length: d })
    this.compare(actor)
    switch (kind) {
      case N.CALLS:
        return this.begins(a)
      case N.ANSWERED:
        return this.answered(note)
      case Called.SLEEPS:
        return this.sleeps(note)
      case Called.CHANGED:
        return this.calls(note)
      case Saw.KEEPS:
        return this.decide()
      case Seen.LOCK:
        if (actor === PARTNER && b === 0) this.had = this.held()
        return
      case N.MOVES:
        return this.moves(a)
      case N.MOVED:
        this.place = a
        return void (this.next = undefined)
      case N.LEAVES:
        return this.leaves(note)
      case N.LEFT:
        return this.hasLeft(note)
      case N.CLOSES:
        return void this.closed.add(a)
      case N.GOT:
      case N.WROTE:
        return this.farAnswer(note)
      case Saw.IN:
        return this.puts(note)
      case Saw.OUT:
        return this.takes(note)
    }
  }
  private begins(wanted: number): void {
    const places = new Set([this.place, this.next ?? this.place])
    this.call = { wanted, places, isDecided: false, moved: 0 }
  }
  private moves(to: Place): void {
    this.next = to
    if (this.call && !this.call.isDecided) this.call.places.add(to)
  }
  private decide(): void {
    if (this.call) this.call.isDecided = true
  }
  private sleeps({ actor, a: address }: Note): void {
    if (actor === PARTNER) return void (this.had = this.held())
    if (actor !== CALLER) return
    this.decide()
    this.asleep = { address, isBeforeTheEnd: false }
  }
  private calls({ actor, a: address }: Note): void {
    if (this.asleep?.address !== address) return
    // The rest of a wake can also reach one that fell asleep only after the end had begun. That one may go on for a moment.
    if (actor === HELPER && this.plan.exits[HELPER]) this.isToLeave = this.asleep.isBeforeTheEnd
    this.asleep = undefined
  }
  /** The first thread does something. */
  private goesOn({ kind, a, step }: Note): void {
    this.asleep = undefined
    if (!this.isToLeave) return
    if (kind !== Called.SLEEPS && kind !== N.ANSWERED && kind !== N.LEAVES) return
    this.isToLeave = false
    this.rules.always(
      KeptProperty.TOLD,
      kind === N.LEAVES && a === 1,
      "a thread was called because its process ends, and it went on with its call",
      `at step ${step}`,
    )
  }
  /** When it fell asleep only after the other one began to leave, it may still find out by itself. */
  private hasLeft({ actor, step }: Note): void {
    if (actor === CALLER || !this.plan.exits[actor]) return
    this.rules.always(
      KeptProperty.TOLD,
      !this.asleep?.isBeforeTheEnd,
      "a thread sleeps in its call, and the other one has ended the process",
      `at step ${step}`,
    )
  }
  /** By a descriptor that is not about to change, or by a call that still needs it. */
  private held(): readonly number[] {
    const { left, place, next, call } = this
    if (left.size === 2) return []
    const held: number[] = [Place.SECOND]
    if (next === undefined) held.push(place)
    if (call && this.isUnderWay(call)) held.push(...call.places)
    return held
  }
  /** It has begun with one certain file, and does not have all that it needs yet. */
  private isUnderWay({ isDecided, places, moved, wanted }: Call): boolean {
    if (!isDecided || places.size > 1) return false
    return this.plan.reads ? moved === 0 : moved < wanted
  }
  private moveBytes({ actor, a: pipe, b: bytes, step }: Note): void {
    const { call } = this
    if (actor !== CALLER || !call) return
    this.rules.always(
      KeptProperty.ONE_FILE,
      call.places.has(pipe),
      "a call moved bytes at a pipe that it did not begin with",
      `at pipe ${pipe} at step ${step}, and it can have begun with ${Array.from(call.places).join(" or ")}`,
    )
    call.isDecided = true
    call.places.clear()
    call.places.add(pipe)
    call.moved += bytes
    if (this.place !== (pipe as Place)) this.rules.sometimes(KeptMoment.WENT_ON)
  }
  private puts(note: Note): void {
    const { actor, a: pipe, b: length } = note
    this.moveBytes(note)
    const writer = actor === CALLER ? CALLER : PARTNER + pipe
    const first = this.sent.get(writer) ?? 0
    this.sent.set(writer, first + length)
    this.streams[pipe]!.put([{ writer, first, length }])
  }
  private takes(note: Note): void {
    const { actor, a: pipe, b: length } = note
    this.moveBytes(note)
    this.due.set(actor, (this.due.get(actor) ?? []).concat(this.streams[pipe]!.take(length)))
  }
  private answered({ a, step }: Note): void {
    const { rules, plan } = this
    const { places, moved, wanted } = this.call!
    this.call = undefined
    if (a > 0 && plan.reads) this.got.set(CALLER, [])
    if (a === -Errno.BADF) {
      rules.sometimes(KeptMoment.NOWHERE)
      return rules.always(
        KeptProperty.ONE_FILE,
        places.has(Place.NOWHERE) && moved === 0,
        "a call was told that nothing is open, and something was",
        `at step ${step}, after ${moved} bytes`,
      )
    }
    const isShort = plan.reads ? a === 0 : a < wanted
    const isOver = Array.from(places).some(
      (pipe) => this.closed.has(pipe) && (!plan.reads || this.streams[pipe]!.held === 0),
    )
    rules.always(
      KeptProperty.ANSWERS,
      a === moved && (!isShort || isOver),
      a === moved
        ? "a call heard of an end that had not come yet"
        : "a call did not say how many bytes it has moved",
      `it was told ${a} of ${wanted} at step ${step}, and it was ${moved}`,
    )
  }
  private farAnswer({ actor, kind, a, b: pipe, step }: Note): void {
    if (kind === N.GOT && a > 0) return void this.got.set(actor, [])
    if (kind === N.WROTE && a === this.plan.far[pipe]) return
    const { held } = this.streams[pipe]!
    this.rules.always(
      KeptProperty.END,
      !this.had.includes(pipe) && (kind === N.WROTE || held === 0),
      "the other process heard of an end too early",
      `at pipe ${pipe} at step ${step}, with ${held} bytes in it`,
    )
  }
  private leaves({ actor, a: isCutShort }: Note): void {
    this.left.add(actor)
    if (this.asleep) this.asleep.isBeforeTheEnd = true
    if (isCutShort) this.rules.sometimes(KeptMoment.TOLD)
    if (actor === CALLER) this.call = undefined
  }
  /** Once a reader does something else, it has told all that it got. */
  private compare(actor: number): void {
    const got = this.got.get(actor)
    if (got === undefined) return
    const [should, has] = [joined(this.due.get(actor) ?? []), joined(got)].map(textOf)
    this.due.delete(actor)
    this.got.delete(actor)
    this.rules.always(
      KeptProperty.ANSWERS,
      should === has,
      "a reader got other bytes than were written there",
      `actor ${actor} got ${has} instead of ${should}`,
    )
  }
  end(): void {
    for (const actor of Array.from(this.got.keys())) this.compare(actor)
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: KeptPlan,
  memory: SharedArrayBuffer,
  { pipes, files }: Left,
): void {
  const story = new Story(rules, plan)
  for (const note of notes) story.add(note)
  story.end()
  rules.always(
    KeptProperty.LEFT,
    pipes === 0 && files === 0,
    "something is still taken by a pipe that nobody has",
    `${pipes} pipes and ${files} files`,
  )
  story.parts.end(memory)
}
