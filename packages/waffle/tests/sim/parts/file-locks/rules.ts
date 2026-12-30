/** Nobody has a lock beside one that excludes it, and nobody is refused without a reason. */
import { LockErrno, LockKind, NO_END } from "../../../../kernel/tables/file-locks.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { PartRules } from "../rules.ts"
import { rowOf } from "../tables.ts"
import { Held } from "./held.ts"
import {
  type FileLocksPlan,
  LAST_BYTE,
  N,
  pageOf,
  type Request,
  Saw,
  slotOf,
  VICTIM,
} from "./plan.ts"
import { type Owner, Rows } from "./rows.ts"

export const FileLocksProperty = {
  ALONE: "file-locks.alone",
  REFUSED: "file-locks.refused",
  /** Somebody only waits while a lock of another one is in its way. */
  WAITS: "file-locks.waits",
  /** After each call the kernel's table has the bytes that the program should have, and no others. */
  ROWS: "file-locks.rows",
  /** In the end nobody has a lock or waits for one. */
  LEFT: "file-locks.left",
} as const
export const FileLocksMoment = {
  WAITED: "file-locks.waited",
  /** Programs would have waited for each other for ever, and one of them was refused. */
  CIRCLE: "file-locks.circle",
  /** A process closed a second descriptor of a file, and lost what it had there. */
  CLOSED: "file-locks.given-up-by-a-close",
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
  /** Who was in the middle of a call when the last lock in its way was given up. Any of them may have taken it off the list, and calls it then. */
  callers: ReadonlySet<Program> | undefined
}
interface Program {
  /** By the file. */
  readonly owners: Owner[]
  /** What it had when it last made no call. */
  held: Held
  asking: Asking | undefined
  /** Its process is being ended, so its locks may be free again. */
  isEnding: boolean
  /** It is in a call, or ended in one, and has not gone to sleep since it last had the kernel's lock. */
  isBusy: boolean
  /** Its Worker has ended, and the page has not yet given up what it had. */
  isDead: boolean
}

/** One lock can end with the last byte that a request names, and another one has no end. */
const BYTES = Array.from({ length: LAST_BYTE + 1 }, (_, byte) => byte).concat(NO_END)

class Story {
  readonly parts: PartRules
  private readonly programs: readonly Program[]
  private readonly rows = new Rows()
  /** The answers to all requests, in the order in which each program made them. */
  private readonly refusals: ReadonlySet<string>
  constructor(
    private readonly rules: Rules,
    private readonly plan: FileLocksPlan,
    notes: readonly Note[],
  ) {
    this.parts = new PartRules(rules, plan.ends ? pageOf(plan) : NOBODY)
    this.programs = plan.programs.map(({ kind }) => ({
      owners: [],
      held: new Held(kind),
      asking: undefined,
      isEnding: false,
      isBusy: false,
      isDead: false,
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
    if (kind === Saw.ROW) this.rows.add(note)
    if (kind === (Seen.LOCK as number) && note.b === 0) this.rows.settle()
    if (kind === N.OWNS)
      program!.owners[a] = { kind: program!.held.kind, number: note.b, inode: note.d }
    // From here on the page does what is left of its call.
    if (kind === N.BURIES) this.ends(this.programs[VICTIM]!)
    if (kind === N.BURIED) {
      this.parts.buried(VICTIM)
      this.leaves(this.programs[VICTIM]!)
    }
    if (kind === N.ASKS)
      this.asks(program!, this.plan.programs[actor]!.requests[a]!, `${actor} ${a}`)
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
        program.isBusy = true
        asking.isAsleep = false
        // It has looked, and hears of whatever comes after that.
        if (note.b === 0) asking.isCalled = false
        return
      case Called.SLEEPS:
        if (asking) asking.hasSlept = asking.isAsleep = true
        return this.isThrough(program)
      case Happened.DIED:
        program.isDead = true
        return
      case N.ENDS:
        return this.ends(program)
      case N.GONE:
        return this.leaves(program)
      case N.GOT:
        return this.gets(program, asking!, note)
      case N.REFUSED:
        return this.isRefused(program, asking!, note)
    }
  }
  private ends(program: Program): void {
    program.isEnding = program.isBusy = true
  }
  /** It has called whoever it had to call. */
  private isThrough(program: Program): void {
    program.isBusy = false
    for (const { asking } of this.programs)
      if (asking?.callers?.has(program))
        asking.callers = new Set(Array.from(asking.callers).filter((one) => one !== program))
  }
  private asks(program: Program, request: Request, name: string): void {
    program.isBusy = true
    program.asking = {
      request,
      isRefused: this.refusals.has(name),
      isBlocked: false,
      isInCircle: false,
      hasSlept: false,
      isCalled: false,
      isAsleep: false,
      isOrphans: false,
      callers: undefined,
    }
  }
  private leaves(program: Program): void {
    this.isThrough(program)
    program.held = new Held(program.held.kind)
    program.asking = undefined
    program.isDead = false
  }
  /** Between its calls nobody else changes its locks. */
  private compare({ held, owners }: Program, { actor, step }: Note): void {
    for (const [file, owner] of owners.entries())
      for (const byte of BYTES) {
        const [has, should] = [this.rows.over(owner, byte), held.modesOf(file, byte)]
        this.rules.always(
          FileLocksProperty.ROWS,
          has.join() === should.join(),
          "the table has other locks than the program",
          `byte ${byte} of file ${file} has [${has.join()}] and not [${should.join()}], after a call of program ${actor} at step ${step}`,
        )
      }
  }
  private othersOf(one: Program): readonly Program[] {
    return this.programs.filter((program) => program !== one)
  }

  private gets(program: Program, asking: Asking, note: Note): void {
    const { actor, a, step } = note
    const { request, hasSlept, isOrphans } = asking
    const other = this.othersOf(program).find((one) =>
      this.surelyHeldBy(one)?.excludes(program.held, request),
    )
    this.rules.always(
      FileLocksProperty.ALONE,
      other === undefined,
      "somebody got a lock that excludes one that another program has",
      `program ${actor} with request ${a} at step ${step}, beside program ${this.programs.indexOf(other!)}`,
    )
    this.isThrough(program)
    const { held } = program
    program.held = held.after(request)
    program.asking = undefined
    this.compare(program, note)
    if (request.closes && held.hasOn(request.file) && !program.held.hasOn(request.file))
      this.rules.sometimes(FileLocksMoment.CLOSED)
    if (hasSlept) this.rules.sometimes(FileLocksMoment.WAITED)
    if (hasSlept && isOrphans) this.rules.sometimes(FileLocksMoment.FREED)
  }
  private isRefused(program: Program, asking: Asking, note: Note): void {
    const { actor, a, b, step } = note
    const { request, isBlocked, isInCircle } = asking
    const isOfProcess = program.held.kind === LockKind.PROCESS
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
    this.isThrough(program)
    program.held = program.held.afterRefusal(request)
    program.asking = undefined
    this.compare(program, note)
    if (b === LockErrno.DEADLK) this.rules.sometimes(FileLocksMoment.CIRCLE)
  }
  private surelyHeldBy({ held, asking, isEnding }: Program): Held | undefined {
    if (isEnding) return undefined
    return asking ? held.during(asking.request) : held
  }
  /** A program may have got its lock before it says so. While it sleeps it has not. */
  private perhapsHeldBy({ held, asking }: Program): Held {
    if (!asking || asking.isRefused || asking.isAsleep) return held
    return held.perhapsWith(asking.request)
  }

  /** Things are only in somebody's way from now on, so this has to be looked at after everything that happens. */
  private lookAround({ step }: Note): void {
    for (const [number, program] of this.programs.entries()) {
      const { asking } = program
      if (!asking) continue
      const others = this.othersOf(program)
      const isBlocked = others.some((one) =>
        this.perhapsHeldBy(one).excludes(program.held, asking.request),
      )
      asking.isBlocked ||= isBlocked
      asking.isInCircle ||= this.isInCircle(program)
      asking.isOrphans ||= others.some(
        (one) => one.isDead && one.held.excludes(program.held, asking.request),
      )
      asking.callers = isBlocked ? undefined : (asking.callers ?? busyOf(others))
      if (!asking.isAsleep || asking.isCalled) continue
      // Whoever gives something up, or finds this one on the list, calls it before its own call is over.
      this.rules.always(
        FileLocksProperty.WAITS,
        isBlocked || asking.callers!.size > 0,
        "somebody waits for a lock that it could have",
        `program ${number} at step ${step}`,
      )
    }
  }
  /** Whether it waits for others who wait for it, all with locks of their processes. While somebody waits it has what it had before. */
  private isInCircle(program: Program): boolean {
    const found = new Set<Program>()
    const next = [program]
    for (let one = next.pop(); one; one = next.pop()) {
      const { request } = one.asking!
      const blockers = this.othersOf(one).filter(
        ({ held, asking }) =>
          asking && held.kind === LockKind.PROCESS && held.excludes(one.held, request),
      )
      if (blockers.includes(program)) return true
      next.push(...blockers.filter((blocker) => !found.has(blocker)))
      for (const blocker of blockers) found.add(blocker)
    }
    return false
  }
}

const busyOf = (programs: readonly Program[]): ReadonlySet<Program> =>
  new Set(programs.filter(({ isBusy }) => isBusy))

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
