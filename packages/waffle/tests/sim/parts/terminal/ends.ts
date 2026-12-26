/** Why programs end, stop, and hear of errors. */
import { Errno, Signal } from "../../../kernel/core.ts"
import type { Note, Rules } from "../../threads.ts"
import {
  Asks,
  FIRST_PROGRAM,
  N,
  PAGE,
  programsOf,
  SHELLS_GROUP,
  shellOf,
  type TerminalPlan,
} from "./plan.ts"
import { HUNG_UP, TerminalMoment, TerminalProperty } from "./properties.ts"
import { programIn } from "./tables.ts"

const { ENDS } = TerminalProperty
const OVER: ReadonlySet<number> = new Set([N.DONE, N.FAILED, N.KILLED, N.ENDS])
/** Each try of a call at the terminal says so. */
export const CALLS: ReadonlySet<number> = new Set([N.WRITES, N.READS, N.ASKS])
const NEVER = Infinity
/** Signals that end nobody. */
const GOES_ON_AFTER: ReadonlySet<number> = new Set([Signal.STOP, Signal.CONT])
/** Between its last look for a signal and the next one, a program may make one call. */
const CALLS_AFTER = 1

interface AtStep {
  readonly step: number
}
interface Front extends AtStep {
  readonly pid: number
}
interface Interrupt extends Front {
  /** A program looks for signals without the lock, so it may hear of one while the change that sends it is still under way. */
  readonly since: number
  /** The shell may have thrown the key away in the same moment. */
  readonly isUnsure: boolean
}
interface Stop extends AtStep {
  readonly program: number
  readonly signal: number
  /** When it went on. */
  until: number
}

export class Ends {
  /** Notes of each program, and those about it. */
  private readonly notes = new Map<number, Note[]>()
  private readonly fronts: Front[]
  private readonly stops: Stop[] = []
  private readonly interrupts: Interrupt[] = []
  /** Calls that have failed at these steps, for a reason that is known. */
  private readonly excused = new Set<number>()
  private shutAt = NEVER
  private shellGoneAt = NEVER
  /** From then on the signals of its end are sent. */
  private shellBuriedAt = NEVER
  /** The terminal was taken from the shell, because the page has shut it. */
  private hungUpAt = NEVER

  constructor(
    private readonly rules: Rules,
    private readonly plan: TerminalPlan,
    front: number,
  ) {
    this.fronts = [{ pid: front, step: 0 }]
  }
  add(note: Note): void {
    const { actor, kind, a, step } = note
    if (kind === N.SHUTS) this.shutAt = step
    if (kind === N.ENDS && a === shellOf(this.plan)) this.shellGoneAt = step
    if (kind === N.BURIED && a === shellOf(this.plan)) this.shellBuriedAt = step
    const isAbout = kind === N.SENDS || kind === N.ENDS
    if (actor === PAGE && !isAbout) return
    const program = isAbout ? a : actor - FIRST_PROGRAM
    const notes = this.notes.get(program) ?? []
    this.notes.set(program, notes)
    notes.push(note)
  }
  excuse(step: number): void {
    this.excused.add(step)
  }
  comesToFront(pid: number, step: number): void {
    this.fronts.push({ pid, step })
    if (pid === 0 && this.isShut) this.hungUpAt = Math.min(this.hungUpAt, step)
  }
  /** Whether its group was in front at this step or later, or nobody was. */
  wasInFront(program: number, since: number): boolean {
    const group = this.groupOf(program)
    return this.frontsFrom(since).some((pid) => pid === 0 || pid === group)
  }
  /** Until then somebody had the terminal open: the last that a program or the shell says while the page has not ended it. */
  get usedUntil(): number {
    const lasts = Array.from(this.notes.values(), (notes) => {
      const end = notes.findIndex(({ kind }) => kind === N.ENDS)
      const own = end < 0 ? notes : notes.slice(0, end)
      return own.findLast(({ kind }) => N[kind] !== undefined && kind !== N.SENDS)?.step ?? 0
    })
    return Math.max(0, ...lasts)
  }
  /** The process in this row was stopped, or goes on. */
  stop(slot: number, signal: number, step: number): number {
    const program = programIn(slot)
    if (signal !== 0) this.stops.push({ program, signal, step, until: NEVER })
    else this.stopOf(program)!.until = step
    return program
  }
  /** The signal that has stopped the process in this row, or 0. */
  stoppedWith(slot: number): number {
    return this.stopOf(programIn(slot))?.signal ?? 0
  }
  private stopOf(program: number): Stop | undefined {
    return this.stops.findLast((stop) => stop.program === program && stop.until === NEVER)
  }
  isStopped(program: number): boolean {
    return this.stopOf(program) !== undefined
  }
  /** The terminal has looked at the key that ends every program in front. */
  interrupt(since: number, step: number, isUnsure: boolean): void {
    this.interrupts.push({ pid: this.front, since, step, isUnsure })
  }
  get front(): number {
    return this.fronts.at(-1)!.pid
  }
  get isShut(): boolean {
    return this.shutAt < NEVER
  }
  /** The terminal no longer belongs to a shell, or soon won't. */
  get isLeft(): boolean {
    return this.isShut || this.shellGoneAt < NEVER || this.hasLeft
  }
  /** The shell leaves when all its programs have. */
  get hasLeft(): boolean {
    return this.isDone(shellOf(this.plan))
  }
  isDone(program: number): boolean {
    return this.of(program).some(({ kind }) => kind === N.DONE)
  }
  /** It has said why it is over. Whoever was ended by the page or the browser may not have come to that. */
  isThrough(program: number): boolean {
    return this.of(program).some(({ kind }) => kind !== N.ENDS && OVER.has(kind))
  }
  isOver(program: number): boolean {
    return this.of(program).some(({ kind }) => OVER.has(kind))
  }
  private of(program: number): readonly Note[] {
    return this.notes.get(program) ?? []
  }
  /** Every program says so when it begins. One that ended before that is in the same group as others of the plan. */
  private groupOf(program: number): number | undefined {
    const { groups } = this.plan
    const members = groups.flatMap((group, one) => (group === groups[program] ? [one] : []))
    for (const one of [program].concat(members)) {
      const begins = this.of(one).find(({ kind }) => kind === N.BEGINS)
      if (begins) return begins.a
    }
    return undefined
  }
  /** Which groups were in front from this step on. */
  private frontsFrom(step: number): readonly number[] {
    const first = this.fronts.findLastIndex((front) => front.step <= step)
    return this.fronts.slice(Math.max(0, first)).map(({ pid }) => pid)
  }

  end(): void {
    const programs = Array.from({ length: programsOf(this.plan) }, (_, program) => program)
    for (const program of programs) {
      for (const note of this.of(program)) this.check(program, note)
      this.isInterrupted(program)
      this.outlivesTheShell(program)
    }
    for (const note of this.of(shellOf(this.plan))) this.checkShell(note)
    this.goesOnAfter(
      shellOf(this.plan),
      this.hungUpAt,
      "the page has shut the terminal, and the shell goes on",
    )
    for (const stop of this.stops) this.checkStop(stop)
  }
  private check(program: number, { kind, a, step }: Note): void {
    if (kind === N.KILLED)
      this.rules.always(
        ENDS,
        this.isKilled(program, step),
        "a program was ended, and nobody has sent it a signal",
        `program ${program} at step ${step}`,
      )
    if (kind === N.FAILED)
      this.rules.always(
        ENDS,
        this.excused.has(step) || (step > this.shutAt && (a === 0 || a === -Errno.IO)),
        "a call has failed at a terminal that works",
        `program ${program} got ${a} at step ${step}`,
      )
  }
  /**
   * Whether a signal had been sent to it by then, with a key too, or the page has ended it, or the terminal or the shell was gone.
   */
  private isKilled(program: number, step: number): boolean {
    const group = this.groupOf(program)
    const isSent = this.of(program).some(
      ({ kind, b, step: at }) =>
        at < step && (kind === N.ENDS || (kind === N.SENDS && !GOES_ON_AFTER.has(b))),
    )
    if (isSent || this.interrupts.some(({ pid, since }) => pid === group && since < step))
      return true
    const goneAt = Math.min(this.shutAt, this.shellGoneAt)
    if (goneAt > step) return false
    // Those in front are told, and every group with somebody whom nobody could let go on any more.
    const { groups } = this.plan
    const wasStopped = this.stops.some(
      (stop) => groups[stop.program] === groups[program] && stop.until > goneAt,
    )
    if (wasStopped) this.rules.sometimes(HUNG_UP)
    return wasStopped || this.frontsFrom(goneAt).includes(group!)
  }
  private isInterrupted(program: number): void {
    const group = this.groupOf(program)
    const at = this.interrupts.find(({ pid, isUnsure }) => pid === group && !isUnsure)?.step
    if (group === undefined || at === undefined) return
    this.goesOnAfter(
      program,
      at,
      "the key that interrupts was typed, and a program in front goes on",
    )
  }
  /** The end of the shell ends whoever is in front. When the page has shut the terminal before, nobody is. */
  private outlivesTheShell(program: number): void {
    const at = this.shellBuriedAt
    if (at === NEVER || this.shutAt < at) return
    const front = this.fronts.findLast(({ pid, step }) => pid !== 0 && step < at)!.pid
    if (this.groupOf(program) === front)
      this.goesOnAfter(program, at, "the shell has ended, and a program in front goes on")
  }
  /** A signal has to end it by then. */
  private goesOnAfter(program: number, at: number, cause: string): void {
    const later = this.of(program).filter(({ kind, step }) => step > at && CALLS.has(kind))
    this.rules.always(
      ENDS,
      later.length <= CALLS_AFTER,
      cause,
      `program ${program} after step ${at}`,
    )
  }
  private checkShell({ kind, a: value, b: what, d: errno, step }: Note): void {
    if (kind !== N.REFUSED) return
    const members = this.plan.groups.flatMap((group, program) => (group === value ? [program] : []))
    const isLeft = members.some((program) => {
      const over = this.of(program).find((note) => OVER.has(note.kind))
      return over === undefined || over.step > step
    })
    const isRight = what === (Asks.GROUP as number) && value !== SHELLS_GROUP && !isLeft
    this.rules.always(
      ENDS,
      step > this.shutAt || isRight,
      "the shell was refused something at a terminal that works",
      `${Asks[what]} ${value} at step ${step}, errno ${errno}`,
    )
  }
  private checkStop({ program, signal, step }: Stop): void {
    const isSent = this.of(program).some(
      ({ kind, b, step: at }) => kind === N.SENDS && b === signal && at < step,
    )
    const front = this.fronts.findLast((one) => one.step <= step)!.pid
    const { holdsBack, reads, writers } = this.plan
    const reader = reads ? this.groupOf(writers.length) : undefined
    const group = this.groupOf(program)
    const isReader = signal === (Signal.TTIN as number) && group === reader
    const isBehind = isReader || (signal === (Signal.TTOU as number) && holdsBack)
    if (isBehind) this.rules.sometimes(TerminalMoment.HELD_BACK)
    this.rules.always(
      ENDS,
      isBehind ? front !== 0 && front !== group : isSent,
      "a program was stopped, and nobody has asked for that",
      `program ${program} with signal ${signal} at step ${step}`,
    )
  }
}
