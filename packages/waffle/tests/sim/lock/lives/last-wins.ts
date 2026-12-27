/**
 * The page tells a Worker to stop, and that one still wins the lock once more, while somebody else waits for the lock. What goes
 * wrong there needs each of the three before one certain access, and hardly any seed brings that about. In `LeavesForGood` at the end
 * the Worker is alone.
 */
import { type Case, Op } from "../../engine.ts"
import { Happened } from "../../threads.ts"
import { isAtLock, LockOrders, type Script } from "../lock-orders.ts"
import { LOCK, MICROSECONDS } from "../watch.ts"
import { End, type Life, type LivesPlan, N, PAGE } from "./plan.ts"

export const [VICTIM, HEIR] = [1, 2] as const
/** The page comes after this time. With the core in Rust, the first change of the victim alone takes longer than its shortest timer. */
export const PAGE_AFTER_MS = 3
/** It rests after its first change. Then the heir goes on until the page wants to end the victim. */
export const victim: Life = {
  times: 2,
  restMs: 0.2,
  end: End.MARKED,
  afterMs: PAGE_AFTER_MS,
  afterSteps: 0,
}
export const heir: Life = { times: 20, restMs: 0, end: End.NEVER, afterMs: 0, afterSteps: 0 }
export const plan: LivesPlan = { isChecked: false, lives: [[victim], [heir]] }
/** Then that timer of the page is over. */
export const PAGE_READY = (PAGE_AFTER_MS + 0.5) * MICROSECONDS
/** Every fourth Worker, about, goes on for long after `terminate`. */
const SEEDS_MOST = 100

export class LastWins extends LockOrders<LivesPlan> {
  /** The heir has just given the lock back when the page comes to end the victim. */
  protected pageComes(): Script {
    this.look([])
    const done = this.notes.find(
      ({ actor, kind, at }) => actor === HEIR && kind === (N.DONE as number) && at > PAGE_READY,
    )
    const early = this.takes(PAGE)?.step ?? Infinity
    if (!done || early < done.step) throw new Error("the page does not wait for the heir")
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
  protected victimGoesOn(script: Script): readonly Script[] {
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
  protected lastSteps(script: Script): readonly number[] {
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

  /** The victim has to go on after `terminate` until it hears that it was told to stop, or longer. */
  protected chooseSeed(script: Script, until = N.STOPPED): void {
    for (this.seed = 1; this.seed <= SEEDS_MOST; this.seed++) {
      this.look(script)
      if (this.noted(VICTIM, until)) return
    }
    throw new Error(`The Worker never comes to ${N[until]}`)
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

/** Longer than the page needs to close the volume. */
const RESTS_MS = 20
/**
 * The page gives up the system and closes the volume while the only Worker rests. Then that one wins the lock once more, and its call
 * is cut off with it. It asks whether it was told to stop, so it leaves the lock to the page, which needs it no more. The Worker comes
 * to its own end, and the lock stays taken for good.
 */
export class LeavesForGood extends LastWins {
  /** Its last call breaks down as many accesses after it was begun, or not at all. */
  private withCut(steps?: number): LivesPlan {
    const cut = steps === undefined ? undefined : { change: 1, steps }
    const life: Life = { ...victim, end: End.NEVER, restMs: RESTS_MS, cut }
    return { ...plan, asks: true, lives: [[life]], stopMs: PAGE_AFTER_MS }
  }
  /** The browser must not stop the Worker before that one is done. */
  private chooseSeedFor(more: Partial<Case<LivesPlan>>): void {
    for (this.seed = 1; this.seed <= SEEDS_MOST; this.seed++) {
      this.look([], more)
      if (!this.noted(VICTIM, Happened.DIED)) return
    }
    throw new Error("The Worker never comes to its own end")
  }
  override *all(): Generator<Case<LivesPlan>> {
    const uncut = { plan: this.withCut() }
    this.chooseSeedFor(uncut)
    const goesOn = this.noted(PAGE, N.TERMINATED)!.step
    const steps = this.accessesOf(VICTIM, goesOn).length
    for (let cut = 1; cut <= steps; cut++) {
      const more = { plan: this.withCut(cut) }
      this.chooseSeedFor(more)
      yield this.caseWith([], more)
    }
  }
}
