/** Nobody has a lock beside one that excludes it, and nobody is refused without a reason. */
import { LockErrno, LockKind, P } from "../../../kernel/core.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { rowOf } from "../tables.ts"
import { Held } from "./held.ts"
import { type FileLocksPlan, N, pageOf, type Request, slotOf, VICTIM } from "./plan.ts"

export const FileLocksProperty = {
  ALONE: "file-locks.alone",
  REFUSED: "file-locks.refused",
  /** Somebody only waits while a lock of another one is in its way. */
  WAITS: "file-locks.waits",
  /** In the end nobody has a lock or waits for one. */
  LEFT: "file-locks.left",
} as const
export const FileLocksMoment = {
  WAITED: "file-locks.waited",
  /** Programs would have waited for each other for ever, and one of them was refused. */
  CIRCLE: "file-locks.circle",
  /** Somebody waited for a lock of a program that ended without giving it back, and got it. */
  FREED: "file-locks.freed-by-a-death",
} as const

/** What is left in the tables. */
export interface Left {
  readonly locks: number
  readonly count: number
  readonly waits: number
}
interface Asking {
  readonly request: Request
  /** Whether it will get it, as far as anybody knows. */
  readonly isRefused: boolean
  /** Since it asks, somebody may have had what it wants, and those who ask waited for each other in a circle with it. */
  isBlocked: boolean
  isInCircle: boolean
  hasSlept: boolean
  /** Somebody has called its process since it last looked. Its Worker is woken only a few steps later, so it may fall asleep between. */
  isCalled: boolean
  isAsleep: boolean
  /** One in its way has died. */
  isOrphans: boolean
}
interface Program {
  /** What it had when it last made no call. */
  held: Held
  asking: Asking | undefined
  /** Its process is being ended, so its locks may be free again. */
  isEnding: boolean
}

class Story {
  readonly parts: PartRules
  private readonly programs: readonly Program[]
  /** The answers to all requests, in the order in which each program made them. */
  private readonly refusals: ReadonlySet<string>
  constructor(
    private readonly rules: Rules,
    private readonly plan: FileLocksPlan,
    notes: readonly Note[],
  ) {
    this.parts = new PartRules(rules, plan.ends ? pageOf(plan) : NOBODY)
    this.programs = plan.programs.map(() => ({
      held: new Held(plan.kind),
      asking: undefined,
      isEnding: false,
    }))
    const refused = notes.filter(({ kind }) => kind === (N.REFUSED as number))
    this.refusals = new Set(refused.map(({ actor, a }) => `${actor} ${a}`))
    for (const note of notes) this.add(note)
  }
  private add(note: Note): void {
    const { actor, kind, a } = note
    this.parts.add(note)
    const program = this.programs[actor]
    // The page has none.
    if (program) this.hears(program, note)
    if (kind === Called.CHANGED) this.calls(a)
    if (kind === N.BURIES) this.programs[VICTIM]!.isEnding = true
    if (kind === N.BURIED) {
      this.parts.buried(VICTIM)
      this.leaves(this.programs[VICTIM]!)
    }
    if (kind === N.ASKS) this.asks(program!, this.plan.programs[actor]![a]!, `${actor} ${a}`)
    this.lookAround(note)
  }
  private calls(word: number): void {
    const called = this.programs.findIndex((_, program) => rowOf(slotOf(program)) + P.Wake === word)
    const asking = this.programs[called]?.asking
    if (asking) asking.isCalled = true
  }
  private hears(program: Program, note: Note): void {
    const { asking } = program
    switch (note.kind) {
      case Seen.LOCK:
        if (!asking) return
        asking.isAsleep = false
        // It has looked, and hears of whatever comes after that.
        if (note.b === 0) asking.isCalled = false
        return
      case Called.SLEEPS:
        if (asking) asking.hasSlept = asking.isAsleep = true
        return
      case Happened.DIED:
        return this.orphans(program)
      case N.ENDS:
        program.isEnding = true
        return
      case N.GONE:
        return this.leaves(program)
      case N.GOT:
        return this.gets(program, asking!, note)
      case N.REFUSED:
        return this.isRefused(program, asking!, note)
    }
  }
  private asks(program: Program, request: Request, name: string): void {
    program.asking = {
      request,
      isRefused: this.refusals.has(name),
      isBlocked: false,
      isInCircle: false,
      hasSlept: false,
      isCalled: false,
      isAsleep: false,
      isOrphans: false,
    }
  }
  private leaves(program: Program): void {
    program.held = new Held(this.plan.kind)
    program.asking = undefined
  }
  private othersOf(one: Program): readonly Program[] {
    return this.programs.filter((program) => program !== one)
  }

  private gets(program: Program, asking: Asking, { actor, a, step }: Note): void {
    const { request, hasSlept, isOrphans } = asking
    const other = this.othersOf(program).find((one) => this.surelyHeldBy(one)?.excludes(request))
    this.rules.always(
      FileLocksProperty.ALONE,
      other === undefined,
      "somebody got a lock that excludes one that another program has",
      `program ${actor} with request ${a} at step ${step}, beside program ${this.programs.indexOf(other!)}`,
    )
    program.held = program.held.after(request)
    program.asking = undefined
    if (hasSlept) this.rules.sometimes(FileLocksMoment.WAITED)
    if (hasSlept && isOrphans) this.rules.sometimes(FileLocksMoment.FREED)
  }
  private isRefused(program: Program, asking: Asking, { actor, a, b, step }: Note): void {
    const { request, isBlocked, isInCircle } = asking
    const isOfProcess = this.plan.kind === LockKind.PROCESS
    // A program that may not wait is told so. One that may is refused only when nobody could ever go on.
    const isRight = program.held.mayWait(request)
      ? isOfProcess && b === LockErrno.DEADLK && isInCircle
      : b === LockErrno.AGAIN && isBlocked
    this.rules.always(
      FileLocksProperty.REFUSED,
      isRight,
      "a lock was refused for no reason",
      `program ${actor} got ${b} for request ${a} at step ${step}`,
    )
    program.held = program.held.afterRefusal(request)
    program.asking = undefined
    if (b === LockErrno.DEADLK) this.rules.sometimes(FileLocksMoment.CIRCLE)
  }
  private surelyHeldBy({ held, asking, isEnding }: Program): Held | undefined {
    if (isEnding) return undefined
    return asking ? held.during(asking.request) : held
  }
  /** A program may have got its lock before it says so. */
  private perhapsHeldBy({ held, asking }: Program): Held {
    return asking && !asking.isRefused ? held.perhapsWith(asking.request) : held
  }

  /** Things are only in somebody's way from now on, so this has to be looked at after everything that happens. */
  private lookAround({ step }: Note): void {
    for (const [number, program] of this.programs.entries()) {
      const { asking } = program
      if (!asking) continue
      const others = this.othersOf(program)
      const isBlocked = others.some((one) => this.perhapsHeldBy(one).excludes(asking.request))
      asking.isBlocked ||= isBlocked
      asking.isInCircle ||= this.isInCircle(program)
      if (!asking.isAsleep || asking.isCalled) continue
      // Whoever gives something up has called those who wait before it says so.
      this.rules.always(
        FileLocksProperty.WAITS,
        isBlocked,
        "somebody waits for a lock that it could have",
        `program ${number} at step ${step}`,
      )
    }
  }
  /** Whether it waits for others who wait for it. While somebody waits it has what it had before. */
  private isInCircle(program: Program): boolean {
    const found = new Set<Program>()
    const next = [program]
    for (let one = next.pop(); one; one = next.pop()) {
      const { request } = one.asking!
      const blockers = this.othersOf(one).filter(
        ({ held, asking }) => asking && held.excludes(request),
      )
      if (blockers.includes(program)) return true
      next.push(...blockers.filter((blocker) => !found.has(blocker)))
      for (const blocker of blockers) found.add(blocker)
    }
    return false
  }
  private orphans(gone: Program): void {
    for (const { asking } of this.othersOf(gone))
      if (asking && gone.held.excludes(asking.request)) asking.isOrphans = true
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: FileLocksPlan,
  memory: SharedArrayBuffer,
  { locks, count, waits }: Left,
): void {
  const { parts } = new Story(rules, plan, notes)
  rules.always(
    FileLocksProperty.LEFT,
    locks === 0 && count === 0 && waits === 0,
    "something is left of locks although every program has ended",
    `${locks} locks, ${count} are counted, and ${waits} wait`,
  )
  parts.end(memory)
}
