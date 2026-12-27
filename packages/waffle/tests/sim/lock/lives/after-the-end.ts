/** What a Worker still does after the page has told it to stop or the browser has ended it, while the page and another Worker want the lock. */
import type { Access, Case, ThreadRunner, ThreadSuite } from "../../engine.ts"
import { Happened, type Note } from "../../threads.ts"
import { isAtLock, type Script } from "../lock-orders.ts"
import { AT_WORK } from "../watch.ts"
import {
  heir,
  HEIR,
  LastWins,
  PAGE_AFTER_MS,
  PAGE_READY,
  plan,
  victim,
  VICTIM,
} from "./last-wins.ts"
import { End, type Life, type LivesPlan, N, PAGE } from "./plan.ts"
import { isGuarded } from "./words.ts"

/** The page ends another Worker right after the victim, and needs the lock for that. */
export const bothPlan: LivesPlan = {
  ...plan,
  lives: plan.lives.concat([[{ ...victim, times: 1 }]]),
}
/** The page gives up the whole system, and then needs the lock to close the volume. */
export const stopPlan: LivesPlan = {
  ...plan,
  lives: [[{ ...victim, end: End.NEVER }], [heir]],
  stopMs: PAGE_AFTER_MS,
}
/** Accesses for whatever tidies up. It needs about ten. */
const TIDIES = 100
type More = Partial<Case<LivesPlan>>
const isAtWork = (access: Access): boolean =>
  isAtLock(access) || access.address === AT_WORK || isGuarded(access.address)

/** The victim goes on although it was told to stop, and somebody else goes on in the middle of that. */
abstract class GoesOn extends LastWins {
  constructor(
    runner: ThreadRunner<LivesPlan>,
    suite: ThreadSuite<LivesPlan>,
    protected readonly whole: LivesPlan,
  ) {
    super(runner, suite, whole, PAGE)
  }
  /** Somebody else goes on before each of these accesses of the victim. */
  protected *before(script: Script, steps: readonly Access[]): Generator<Script> {
    for (const { own } of steps)
      for (const other of [PAGE, HEIR]) yield script.concat([[VICTIM, own, other]])
  }
  /** Then the victim goes on in the middle of that, until the other one has had the lock and given it back. */
  protected *between(script: Script, more?: More): Generator<Script> {
    const [who, at, other] = script.at(-1)!
    if (who !== VICTIM) return
    this.look(script, more)
    const before = this.accessesOf(VICTIM).findLast(({ own }) => own < at)!.step
    const has = this.takes(other, before)?.step ?? before
    const last = this.givesBack(other, has)?.step ?? Infinity
    const steps = this.accessesOf(other, before).filter(isAtWork)
    for (const { own, step } of steps) if (step <= last) yield script.concat([[other, own, VICTIM]])
  }
  /** The heir's first change that is done when the page could come. */
  private heirWhenReady(): Note {
    return this.notes.find(
      ({ actor, kind, at }) => actor === HEIR && kind === (N.DONE as number) && at > PAGE_READY,
    )!
  }
  /** The victim waits after each change, and the page would come there. So the heir makes the time pass before its first one. */
  protected victimsTurn(): Script {
    const heirFirst: Script = [[VICTIM, 1, HEIR]]
    this.look(heirFirst)
    const ready = this.heirWhenReady()
    return heirFirst.concat([[HEIR, this.givesBack(HEIR, ready.step)!.own + 1, VICTIM]])
  }
  /** What it does once it knows that it has to stop. */
  private afterStop(script: Script): readonly Access[] {
    this.look(script)
    return this.accessesOf(VICTIM, this.noted(VICTIM, N.STOPPED)!.step).filter(isAtWork)
  }
  /** The victim hears in this order that it has to stop, and somebody else comes at each step after that. */
  protected *stopped(script: Script): Generator<Case<LivesPlan>> {
    this.chooseSeed(script, N.LOADED)
    const steps = this.afterStop(script)
    yield this.caseWith(script)
    for (const beside of this.before(script, steps)) {
      yield this.caseWith(beside)
      for (const between of this.between(beside)) yield this.caseWith(between)
    }
  }
}
/**
 * The victim has won the lock once more, and there its code is cut off. What tidies up after a broken call runs all the same. When
 * the plan has `asks`, it leaves everything to the page, and otherwise it does not ask first whether it was told to stop. The page
 * or the heir goes on in the middle of that, and the victim in the middle of what that one does.
 */
export class TidiesAfterLastWin extends GoesOn {
  /** Its call breaks down as many accesses after it has won, and then perhaps what tidies up, after `again` more. */
  private withCuts(steps: number, again?: number): LivesPlan {
    const { whole } = this
    const life: Life = { ...whole.lives[0]![0]!, cut: { change: 1, steps, again } }
    return { ...whole, lives: whole.lives.with(0, [life]) }
  }
  /** Somebody else goes on before each access that the victim makes once it was cut off. */
  private *beside(script: Script, more: More): Generator<Script> {
    this.look(script, more)
    const cut = this.noted(VICTIM, Happened.CUT_OFF)
    // Before the first of these cases runs, because that forgets the accesses.
    const steps = cut ? this.accessesOf(VICTIM, cut.step - 1) : []
    yield script
    yield* this.before(script, steps)
  }
  private *endedAt(script: Script, own: number): Generator<Case<LivesPlan>> {
    const more: More = { deaths: [[VICTIM, own, TIDIES]] }
    for (const beside of this.beside(script, more)) {
      yield this.caseWith(beside, more)
      for (const between of this.between(beside, more)) yield this.caseWith(between, more)
    }
  }
  /** Somebody else may be in the middle of a change when the victim tidies up, and has the lock then. */
  private *broken(script: Script, steps: number): Generator<Case<LivesPlan>> {
    const more: More = { plan: this.withCuts(steps) }
    for (const beside of this.beside(script, more)) {
      yield this.caseWith(beside, more)
      for (const between of this.between(beside, more)) yield this.caseWith(between, more)
    }
  }
  private *brokenTwice(script: Script, steps: number): Generator<Case<LivesPlan>> {
    for (let again = 0; again < MOST_AGAIN; again++) {
      const more: More = { plan: this.withCuts(steps, again) }
      for (const beside of this.beside(script, more)) yield this.caseWith(beside, more)
    }
  }
  override *all(): Generator<Case<LivesPlan>> {
    const comes = this.pageComes()
    for (const script of this.victimGoesOn(comes)) {
      this.chooseSeed(script)
      const last = this.lastSteps(script)
      for (const own of last) yield* this.endedAt(script, own)
      for (const own of last) yield* this.broken(script, own - last[0]! + 1)
      for (const own of last) yield* this.brokenTwice(script, own - last[0]! + 1)
    }
  }
}
/** `abandon` makes about so many accesses. */
const MOST_AGAIN = 8

/** Two of its calls want the lock, one right after the other. */
const wantsItTwice: Partial<Life> = { times: 1, restMs: 0, loads: 1 }
/**
 * The page tells the victim to stop before that one has the lock for the first time. What brings its program hears that and gives
 * the lock back. Its change wins the lock again, and the browser ends it at one step after the other. When it asks first, it leaves
 * that lock to the page, and only then it says what the first call has heard. So whether it has given the lock back can only be seen
 * when the call hears it. Seed 1465 of `lock-lives-in-rust` came to that.
 */
export class EndsAfterStop extends GoesOn {
  constructor(runner: ThreadRunner<LivesPlan>, suite: ThreadSuite<LivesPlan>, whole: LivesPlan) {
    const life = { ...whole.lives[0]![0]!, ...wantsItTwice }
    super(runner, suite, { ...whole, lives: whole.lives.with(0, [life]) })
  }
  protected override pageComes(): Script {
    const begins = this.victimsTurn()
    this.look(begins)
    return begins.concat([[VICTIM, this.takes(VICTIM)!.own, PAGE]])
  }
  override *all(): Generator<Case<LivesPlan>> {
    for (const script of this.victimGoesOn(this.pageComes())) {
      this.chooseSeed(script)
      const last = this.lastSteps(script)
      yield this.caseWith(script)
      for (const own of last) yield this.caseWith(script, { deaths: [[VICTIM, own, TIDIES]] })
    }
  }
}

/** It closes files in each change, so also in the last one before it hears that it has to stop, and it brings a program meanwhile. */
const frees: Partial<Life> = { times: 12, restMs: 0, frees: true, loads: 20 }
/** The heir still wants the lock when the page is ready. */
const busyHeir: Life = { ...heir, times: 200 }
/**
 * The victim has let go of two files. After its change it frees the second one, and only there it hears that it has to stop. What
 * brings a program wants to free that file too, because the host goes on for a while: a call that says "stop" has broken down for it.
 */
export class FreesAfterStop extends GoesOn {
  constructor(runner: ThreadRunner<LivesPlan>, suite: ThreadSuite<LivesPlan>, whole: LivesPlan) {
    const lives = whole.lives.with(0, [{ ...whole.lives[0]![0]!, ...frees }]).with(1, [busyHeir])
    super(runner, suite, { ...whole, lives })
  }
  /** The page comes as soon as the victim has given the lock back after its first change. */
  protected override pageComes(): Script {
    const begins = this.victimsTurn()
    this.look(begins)
    const done = this.noted(VICTIM, N.DONE)!
    return begins.concat([[VICTIM, this.givesBack(VICTIM, done.step)!.own + 1, PAGE]])
  }
  override *all(): Generator<Case<LivesPlan>> {
    for (const script of this.victimGoesOn(this.pageComes())) yield* this.stopped(script)
  }
}

/**
 * Its only call breaks down when so many accesses were made after the change. Then one of its files is still to be freed. It does not
 * rest after that, or the page would come there each time, and it would hear that it has to stop before it frees anything.
 */
const seeks = (steps: number): Partial<Life> => ({
  times: 1,
  restMs: 0,
  frees: true,
  loads: 1,
  seeks: true,
  cut: { change: 0, steps, whenDone: true },
})
/** More than it makes. */
const UNCUT = 1 << 20
/**
 * The victim still has a file to free after a call that broke down, and does that once it has looked for a program in vain. It hears
 * that it has to stop when it takes the lock for that.
 */
class SeeksAfterStop extends GoesOn {
  constructor(
    runner: ThreadRunner<LivesPlan>,
    suite: ThreadSuite<LivesPlan>,
    whole: LivesPlan,
    steps: number,
  ) {
    const life = { ...whole.lives[0]![0]!, ...seeks(steps) }
    super(runner, suite, { ...whole, lives: whole.lives.with(0, [life]).with(1, [busyHeir]) })
  }
  /** From when its change is done until it takes the lock again to free the second file. */
  stepsUntilItFrees(): number {
    this.look(this.victimsTurn())
    const done = this.noted(VICTIM, N.DONE)!.step
    // The core in Rust says that only after its call.
    const frees = Math.max(done, this.noted(VICTIM, N.FREES)!.step)
    const before = this.accessesOf(VICTIM).findLast(({ step }) => step <= frees)!
    return this.takes(VICTIM, this.givesBack(VICTIM, done)!.step)!.own - before.own - 1
  }
  /** The page comes each time that the victim is about to take the lock for something else than its change. */
  private pageComesEachTime(): readonly Script[] {
    const begins = this.victimsTurn()
    this.look(begins)
    const takes = this.allTakes(VICTIM, this.noted(VICTIM, N.TIDIED)!.step)
    return takes.map(({ own }) => begins.concat([[VICTIM, own, PAGE]]))
  }
  override *all(): Generator<Case<LivesPlan>> {
    for (const comes of this.pageComesEachTime())
      for (const script of this.victimGoesOn(comes)) yield* this.stopped(script)
  }
}
export function seeksAfterStop(
  runner: ThreadRunner<LivesPlan>,
  suite: ThreadSuite<LivesPlan>,
  whole: LivesPlan,
): Iterable<Case<LivesPlan>> {
  const steps = new SeeksAfterStop(runner, suite, whole, UNCUT).stepsUntilItFrees()
  return new SeeksAfterStop(runner, suite, whole, steps).all()
}
