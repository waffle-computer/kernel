/** A writer between two of its steps: whether somebody who waited has had the lock before it takes the lock again. */
import {
  IS_RETIRED,
  LOCK_OWNER,
  LOCK_WAITERS,
  ONE_TURN,
  PAGE_WAITS,
} from "../../../../kernel/tables/store.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { ASIDE_FOR_PAGE, type LockRules } from "../rules.ts"
import { NOBODY } from "../owners.ts"
import type { Sleeper } from "../sleepers.ts"
import { For, MICROSECONDS, Seen } from "../watch.ts"
import type { PageAsks } from "./page-asks.ts"
import { N } from "./plan.ts"
import {
  Moment,
  NEW_MARK_TAKEN_BACK,
  OLD_TURN,
  TAKEN_BACK_EARLY,
  TurnProperty,
} from "./properties.ts"

/** So long a writer waits at the most until somebody has had a turn, when no page asks. In microseconds, as all times here. */
const ASIDE = 1 * MICROSECONDS
/** Times are rounded. */
const ROUNDED = 2
/** It decides for whom it waits with one look, and falls asleep after another one. A mark that both have found is one that it knows of. */
const LOOKS = 2

/** What has happened since a Worker began to want the lock. */
interface Wish {
  /** Somebody else had it. */
  hasWaited: boolean
  hasSlept: boolean
  /** It has had the lock, and given it back. */
  isOver: boolean
}
/** From the moment in which a writer gives the lock back until it has it again. */
interface Aside {
  readonly at: number
  readonly step: number
  /** Somebody had noted that they wait. */
  readonly isMarked: boolean
  /** The page had asked, whatever the word says. */
  readonly isAsked: boolean
  /** Which mark of the page was there then. */
  readonly marks: number
  /** The mark of the page was there at some time since then. */
  isForPage: boolean
  /** Who slept for the lock. */
  readonly sleepers: readonly Sleeper[]
  /** It has woken somebody while the page asked, and looks whether anybody had a turn. */
  isLooking: boolean
  /** The mark of the page for which it sleeps, if it does. */
  mark: number | undefined
  /** How often it has woken somebody. */
  wakes: number
  /** For so long it stood still by itself. */
  heldUs: number
  /** Somebody who had waited had the lock. */
  hadTurn: boolean
  /** One of those has also counted it, after the writer has read the count and woken somebody. So the writer can know. */
  isTold: boolean
  /** A turn was counted by somebody who may have had it before. */
  isLate: boolean
  /** A turn was counted by anybody, and at some moment after that the page had no mark there. Only then it may go on early. */
  isCounted: boolean
  mayGoOn: boolean
}

export class Asides {
  private readonly asides = new Map<number, Aside>()
  /** For which mark of the page each writer has waited last. */
  private readonly waitedFor = new Map<number, number>()
  /** Workers that want the lock. The mark in it only says what the lock thinks of them. */
  private readonly wishes = new Map<number, Wish>()
  /**
   * Who has had the lock after a wait and has not counted that yet. One that did not have to sleep for it need not. The core in
   * Rust counts right after it has given the lock back.
   */
  private readonly winners = new Map<number, Wish>()
  private readonly told = new Set<number>()

  constructor(
    private readonly rules: Rules,
    private readonly lock: LockRules,
    private readonly asks: PageAsks,
    private readonly who: { readonly writers: number; readonly page: number },
  ) {}
  isAside(actor: number): boolean {
    return this.asides.has(actor)
  }
  get count(): number {
    return this.asides.size
  }

  /** Before the rules of the lock see the same note, because they forget who had it. */
  add(note: Note): void {
    const { actor, kind, a, b } = note
    this.look(note)
    if (this.asks.hasMark) for (const aside of this.asides.values()) aside.isForPage = true
    // That one stops, whatever it owes.
    if (kind === Happened.DIED || kind === N.RETIRED) this.winners.delete(actor)
    if (kind === Happened.DIED && this.asides.delete(actor)) this.rules.sometimes(Moment.GONE_ASIDE)
    if (kind === Happened.HELD) this.hold(actor, a)
    if (kind === N.WANTS) this.wish(note)
    // The page does not use a number again here.
    if (kind === Seen.MARK && b === IS_RETIRED) this.told.add(a - 1)
    if (kind === Seen.LOCK) this.change(note)
    if (kind === Seen.TURNS && (a ^ b) >= ONE_TURN) this.countTurn(note)
    if (kind === Seen.TURNS && !this.asks.hasMark)
      for (const aside of this.asides.values()) aside.mayGoOn ||= aside.isCounted
    if (kind === Seen.SLEEPS && (a as For) === For.LOCK) this.waits(actor)
    if (kind === Seen.SLEEPS && (a as For) === For.TURN) this.sleeps(note)
    if (kind === Seen.SLEEPS && (a as For) === For.TURN && b > ASIDE) this.waitForPage(note)
    if (kind === Seen.WAKES && (a as For) === For.LOCK) this.wake(actor)
    if (kind === N.ON) this.goOn(note)
  }
  private wish(note: Note): void {
    this.mustHaveCounted(note)
    const hasWaited = this.lock.owners.holder !== NOBODY
    this.wishes.set(note.actor, { hasWaited, hasSlept: false, isOver: false })
  }
  /** A page never sleeps for it. It counts one for each of its calls instead, see `PageAsks`. */
  private mustHaveCounted({ actor, step }: Pick<Note, "actor" | "step">): void {
    this.rules.always(
      TurnProperty.COUNTED,
      !this.winners.get(actor)?.hasSlept,
      "somebody slept for the lock, had it and counted no turn, so writers wait on",
      placeOf(actor, step),
    )
    this.winners.delete(actor)
  }
  /** Everybody who is still there is done. */
  finish(step: number): void {
    for (const actor of Array.from(this.winners.keys())) this.mustHaveCounted({ actor, step })
  }
  /** A sleeper looks again only when it is woken. */
  private look(note: Note): void {
    const { actor, kind, a: old, b: now } = note
    const own = this.asides.get(actor)
    if (own && kind !== Seen.WAKES && kind !== N.ASIDE) own.isLooking = false
    const isTakenBack = kind === Seen.TURNS && (old & ~now & PAGE_WAITS) !== 0
    if (!isTakenBack || actor === this.who.page) return
    this.takeBack(own, note)
    if (Array.from(this.asides.values()).some(({ isLooking }) => isLooking))
      this.rules.sometimes(TAKEN_BACK_EARLY)
  }
  /**
   * From here on nobody waits for the page. Only a writer that stands aside may see to that, and only after the page had its time.
   * One that has begun to wait for a Worker does not look for new marks. When its shorter time is over, it takes back the one
   * that the page has left meanwhile. The page leaves another one with its next look. A writer that has seen the mark before it
   * fell asleep has to give the page its time, see `sleeps`.
   */
  private takeBack(aside: Aside | undefined, { actor, at, step }: Note): void {
    const { rules, asks } = this
    if (!aside)
      return rules.always(
        TurnProperty.PAGE,
        false,
        "somebody takes back the mark of the page who does not stand aside for it",
        placeOf(actor, step),
      )
    const isNew = aside.mark === undefined && !(aside.isAsked && aside.marks === asks.marks)
    if (isNew) rules.sometimes(NEW_MARK_TAKEN_BACK)
    const took = at - aside.at + ROUNDED
    rules.always(
      TurnProperty.PAGE,
      took >= (isNew ? ASIDE : ASIDE_FOR_PAGE),
      "a writer takes back the mark of the page, which still had time to come",
      `${placeOf(actor, step)} after ${took / MICROSECONDS} ms`,
    )
  }
  private waits(actor: number): void {
    const wish = this.wishes.get(actor)
    if (wish) wish.hasSlept = true
  }
  private hold(actor: number, us: number): void {
    const aside = this.asides.get(actor)
    if (aside) aside.heldUs += us
  }
  private wake(actor: number): void {
    const aside = this.asides.get(actor)
    if (aside) aside.wakes++
  }

  private change(note: Note): void {
    const { actor, a: old, b: now } = note
    const { holder } = this.lock.owners
    if (now === 0) {
      if (holder === actor) this.giveBack(note)
      return
    }
    // Somebody has only noted that they wait.
    if ((old & LOCK_OWNER) === (now & LOCK_OWNER)) return
    const isPage = actor === this.who.page
    const wish = this.wishes.get(actor)
    if (wish?.hasWaited) this.winners.set(actor, wish)
    this.wishes.delete(actor)
    if (isPage ? this.asks.hasWaited : wish?.hasWaited)
      for (const [writer, aside] of this.asides) if (writer !== actor) aside.hadTurn = true
    this.takeAgain(note)
    for (const other of this.wishes.values()) other.hasWaited = true
  }
  private giveBack(note: Note): void {
    const { actor } = note
    const winner = this.winners.get(actor)
    if (winner) winner.isOver = true
    if (actor < this.who.writers) this.begin(note)
  }
  private begin({ actor, a: old, at, step }: Note): void {
    this.asides.set(actor, {
      at,
      step,
      isMarked: (old & LOCK_WAITERS) !== 0,
      isAsked: this.asks.isAsking,
      marks: this.asks.marks,
      isForPage: this.asks.hasMark,
      sleepers: this.lock.sleepers.forLock(at),
      isLooking: (old & LOCK_WAITERS) !== 0 && this.asks.hasMark,
      mark: undefined,
      wakes: 0,
      heldUs: 0,
      hadTurn: false,
      isTold: false,
      isLate: false,
      isCounted: false,
      mayGoOn: false,
    })
  }

  private countTurn({ actor, step }: Note): void {
    const { rules, winners, who, told } = this
    const isPage = actor === who.page
    const winner = winners.get(actor)
    const isEarned = winners.delete(actor)
    // The page counts one also when it gives up, so that nobody waits for it. `PageAsks` looks at those.
    if (!isPage)
      rules.always(
        TurnProperty.EARNED,
        isEarned,
        "somebody counts a turn without having had the lock after a wait",
        placeOf(actor, step),
      )
    // Others have the lock while they count, or have just given it back, unless it was taken from them because they were told to stop.
    const isLate = isPage || told.has(actor) || winner?.isOver === true
    for (const aside of this.asides.values()) {
      aside.isCounted = true
      aside.isLate ||= isLate
      aside.isTold ||= isEarned && !isLate && aside.wakes > 0
    }
  }
  private sleeps({ actor, at, step, b: limit, d: looks }: Note): void {
    const aside = this.asides.get(actor)
    if (!aside) return
    this.rules.always(
      TurnProperty.PAGE,
      looks < LOOKS || at + limit - aside.at + ROUNDED >= ASIDE_FOR_PAGE,
      "a writer has seen that the page waits, and gives it no more time than a Worker",
      placeOf(actor, step),
    )
    const hasReason = aside.isForPage || aside.wakes > 0
    this.rules.always(
      TurnProperty.SHORT,
      hasReason && (!aside.isTold || this.asks.hasMark),
      hasReason
        ? "a writer sleeps until somebody has a turn, and somebody already had one"
        : "a writer sleeps until somebody has a turn, and has woken nobody",
      placeOf(actor, step),
    )
  }
  /** It waits for each mark in one of its pauses only. A page that stands still would hold it up after every step otherwise. */
  private waitForPage({ actor, step }: Note): void {
    const aside = this.asides.get(actor)
    const { marks } = this.asks
    if (!aside || aside.mark === marks) return
    const isNew = marks > 0 && (aside.mark !== undefined || this.waitedFor.get(actor) !== marks)
    this.rules.always(
      TurnProperty.MARK,
      isNew,
      "a writer waits for the page again, which has not asked since it did so before",
      placeOf(actor, step),
    )
    aside.mark = marks
    this.waitedFor.set(actor, marks)
  }
  private goOn({ actor, at, step }: Note): void {
    const aside = this.asides.get(actor)
    if (!aside) return
    const took = at - aside.at
    // Meanwhile the others may have gone on, and each access takes a microsecond.
    const limit = aside.isForPage ? ASIDE_FOR_PAGE : ASIDE
    const most = limit + aside.heldUs + (step - aside.step) + ROUNDED
    this.rules.always(
      TurnProperty.SHORT,
      took <= most,
      "a writer stood aside for longer than it may",
      `writer ${actor} for ${took / MICROSECONDS} ms until step ${step}`,
    )
    if (took - aside.heldUs >= ASIDE_FOR_PAGE) this.rules.sometimes(Moment.PAGE_LATE)
  }

  /** The purpose of it all. */
  private takeAgain({ actor, at, step }: Note): void {
    const { rules } = this
    const aside = this.asides.get(actor)
    this.asides.delete(actor)
    // Nobody waited. A page that found the lock free when it wanted to mark it is one that looks again.
    if (!aside || (!aside.isMarked && aside.sleepers.length === 0)) return
    const took = at - aside.at + ROUNDED
    const detail = `${placeOf(actor, step)} after ${took / MICROSECONDS} ms`
    // The writer only knows of the page when the lock says that somebody waits. The next look of the page sees to that.
    if (aside.isMarked && aside.isAsked)
      rules.always(
        TurnProperty.PAGE,
        !this.asks.isAsking || aside.mayGoOn || took >= ASIDE_FOR_PAGE,
        "a writer takes the lock again, and the page still waits",
        detail,
      )
    if (aside.hadTurn) return rules.always(TurnProperty.KEPT, true, "")
    if (aside.isLate) return rules.sometimes(OLD_TURN)
    rules.always(
      TurnProperty.KEPT,
      aside.wakes === 0 || took >= ASIDE,
      "a writer takes the lock again, and whom it woke had no turn",
      detail,
    )
    this.lookAtSleepers(aside, placeOf(actor, step), at)
  }
  /** Whoever slept when the writer gave the lock back, and still does. */
  private lookAtSleepers({ sleepers, wakes }: Aside, detail: string, now: number): void {
    const { rules, lock } = this
    const next = sleepers.find((one) => one.until > now && lock.sleepers.isAsleep(one))
    if (!next || wakes > 1) return rules.always(TurnProperty.NEXT, true, "")
    // The first wake may have gone to somebody who does not come. After its wait the writer wakes another one.
    if (wakes === 1)
      return rules.always(
        TurnProperty.NEXT,
        false,
        "whom a writer woke never came, and nobody else was woken",
        `${detail}, and actor ${next.actor} sleeps`,
      )
    const isHeldUp = lock.sleepers.isHeldUp(next)
    if (isHeldUp) rules.sometimes(Moment.PASSED_OVER)
    rules.always(
      TurnProperty.NEXT,
      isHeldUp,
      "a writer gave the lock back and woke nobody",
      `${detail}, and actor ${next.actor} sleeps`,
    )
  }
}
const placeOf = (actor: number, step: number): string => `actor ${actor} at step ${step}`
