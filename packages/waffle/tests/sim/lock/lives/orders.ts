/**
 * The page tells a Worker to stop, and that one still wins the lock once more, while somebody else waits for the lock. What goes
 * wrong there needs each of the three before one certain access, and hardly any seed brings that about.
 */
import { LOCK_OWNER } from "../../../kernel/core.ts"
import { type Access, type Case, Op, type Outcome, type Switch } from "../../engine.ts"
import { Happened, type Note } from "../../threads.ts"
import { FROM_STOPPED } from "../properties.ts"
import { Scripted, searchOf } from "../scripted.ts"
import { isAboutLock, LOCK, MICROSECONDS, Seen } from "../watch.ts"
import { End, type Life, type LivesPlan, N, PAGE } from "./plan.ts"
import { LivesMoment } from "./rules.ts"
import { lockLives } from "./suite.ts"

const [VICTIM, HEIR] = [1, 2] as const
/** It rests after its first change until the page wants to end it. */
const victim: Life = { times: 2, restMs: 0.2, end: End.MARKED, afterMs: 0, afterSteps: 0 }
const heir: Life = { times: 20, restMs: 0, end: End.NEVER, afterMs: 0, afterSteps: 0 }
const plan: LivesPlan = { isChecked: false, lives: [[victim], [heir]] }
/** Then the shortest timer of the page is over. */
const PAGE_READY = 1.5 * MICROSECONDS
/** Every fourth Worker, about, goes on for long after `terminate`. */
const SEEDS_MOST = 100

type Script = readonly Switch[]
/** Between two of these it makes no difference to the lock when somebody else goes on. */
const isAtLock = ({ address }: Access): boolean => isAboutLock(address)

class LastWins extends Scripted<LivesPlan> {
  private notes: readonly Note[] = []
  private readonly look = (script: Script, more?: Partial<Case<LivesPlan>>): Outcome<LivesPlan> => {
    const outcome = this.run(this.caseWith(script, more))
    this.notes = outcome.notes
    return outcome
  }
  private noted(who: number, kind: number, after = 0): Note | undefined {
    return this.notes.find((note) => note.actor === who && note.kind === kind && note.step > after)
  }
  private accessesOf(who: number, after = 0): readonly Access[] {
    return Array.from(this.accesses()).filter(({ actor, step }) => actor === who && step > after)
  }
  /** The first access after step `after` of the run with which `who` takes the lock. */
  private takes(who: number, after = 0): Access | undefined {
    return this.changes(who, after, (now) => now !== 0)
  }
  private givesBack(who: number, after = 0): Access | undefined {
    return this.changes(who, after, (now) => now === 0)
  }
  private changes(who: number, after: number, isIt: (now: number) => boolean): Access | undefined {
    const found = this.notes.find(
      ({ actor, kind, a: old, b: now, step }) =>
        actor === who &&
        kind === (Seen.LOCK as number) &&
        step > after &&
        ((old ^ now) & LOCK_OWNER) !== 0 &&
        isIt(now),
    )
    return found && this.accessesOf(who).find(({ step }) => step === found.step)
  }

  /** The heir has just given the lock back when the page comes to end the victim. */
  private pageComes(): Script {
    this.look([])
    const done = this.notes.find(
      ({ actor, kind, at }) => actor === HEIR && kind === (N.DONE as number) && at > PAGE_READY,
    )!
    return [[HEIR, this.givesBack(HEIR, done.step)!.own + 1, PAGE]]
  }
  /** While the page has the lock the heir asks for it, and stops before one of its looks at the lock, or sleeps. */
  private *heirAsks(comes: Script): Generator<Script> {
    this.look(comes)
    const inside = comes.concat([[PAGE, this.takes(PAGE)!.own + 1, HEIR]])
    this.look(inside)
    const asks = this.accessesOf(HEIR, this.takes(PAGE)!.step)
    const sleeps = asks.findIndex(({ op }) => op === (Op.WAIT as number))
    for (const { own } of asks.slice(1, sleeps + 1).filter(isAtLock))
      yield inside.concat([[HEIR, own, PAGE]])
    yield inside
  }
  /** Where the victim can go on: from when the page gives the lock back until it has looked who has it, and waits for the end. */
  private victimGoesOn(script: Script): readonly Script[] {
    this.look(script)
    const ends = this.noted(PAGE, N.TERMINATED)!.step
    const steps = this.accessesOf(PAGE, this.givesBack(PAGE)!.step).filter(isAtLock)
    const looks = steps.findIndex(({ address, step }) => address === LOCK && step > ends)
    return steps
      .slice(0, looks + 1)
      .map(({ own }) => own)
      .concat(steps[looks]!.own + 1)
      .map((own) => script.concat([[PAGE, own, VICTIM]]))
  }
  /** Its steps from when it has won the lock once more, or none. */
  private lastSteps(script: Script): readonly number[] {
    this.look(script)
    const won = this.takes(VICTIM, this.givesBack(PAGE)!.step)
    return won ? this.accessesOf(VICTIM, won.step).map(({ own }) => own) : []
  }

  /** The heir goes on while the victim has the lock. */
  private *besideVictim(script: Script): Generator<Script> {
    for (const own of this.lastSteps(script)) yield script.concat([[VICTIM, own, HEIR]])
  }
  /** The victim is gone with the lock. The page finds that out, and the heir comes before one of its steps, until it has the lock. */
  private *afterVictim(script: Script): Generator<Case<LivesPlan>> {
    for (const own of this.lastSteps(script)) {
      const deaths = { deaths: [[VICTIM, own]] } as const
      yield this.caseWith(script, deaths)
      for (const between of this.heirComes(script, deaths)) yield this.caseWith(between, deaths)
    }
  }
  private *heirComes(script: Script, deaths: Partial<Case<LivesPlan>>): Generator<Script> {
    this.look(script, deaths)
    const died = this.noted(VICTIM, Happened.DIED)!.step
    const has = this.takes(PAGE, died)!
    const steps = this.accessesOf(PAGE, died).filter(({ step }) => step <= has.step + 1)
    for (const { own } of steps) {
      const comes = script.concat([[PAGE, own, HEIR]])
      yield comes
      for (const inside of this.heirsSteps(comes, deaths, own))
        yield comes.concat([[HEIR, inside, PAGE]])
    }
  }
  /** From when the heir comes until it gives the lock back, if it gets it. */
  private heirsSteps(
    comes: Script,
    deaths: Partial<Case<LivesPlan>>,
    pageAt: number,
  ): readonly number[] {
    this.look(comes, deaths)
    const before = this.accessesOf(PAGE).findLast(({ own }) => own < pageAt)!.step
    const last = this.givesBack(HEIR, before)?.step ?? before
    return this.accessesOf(HEIR, before)
      .filter(({ step }) => step <= last)
      .slice(1)
      .map(({ own }) => own)
  }

  /** The victim has to go on after `terminate` until it hears that it was told to stop. */
  private chooseSeed(script: Script): void {
    for (this.seed = 1; this.seed <= SEEDS_MOST; this.seed++) {
      this.look(script)
      if (this.noted(VICTIM, N.STOPPED)) return
    }
    throw new Error("The Worker never hears that it was told to stop")
  }
  *all(): Generator<Case<LivesPlan>> {
    const comes = this.pageComes()
    const late = this.victimGoesOn(comes).at(-1)!
    this.chooseSeed(late)
    for (const asks of this.heirAsks(comes))
      for (const script of this.victimGoesOn(asks))
        for (const one of this.besideVictim(script)) yield this.caseWith(one)
    yield* this.afterVictim(late)
  }
}

export const livesSearches = {
  "last-win": searchOf(lockLives, [FROM_STOPPED, LivesMoment.HEARD], (runner) =>
    new LastWins(runner, lockLives, plan, PAGE).all(),
  ),
}
