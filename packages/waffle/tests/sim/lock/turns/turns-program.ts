/**
 * Workers that take the lock again and again and step aside each time, others that sleep for it, and a page that asks for it,
 * gives up, and ends one of them. Two words change together under the lock, so whoever comes in while they differ sees a
 * change that is only half done.
 */
import { Files, PAGE_OWNER, SharedLock, WORD_BYTES } from "../../../kernel/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { AT, formatTables, nameOf, storeWords, TABLES_BYTES } from "../tables.ts"
import { LockWatch, Seen } from "../watch.ts"
import { Call, type End, mayGiveUp, N, type PageCall, pageOf, type TurnsPlan } from "./plan.ts"
import { check } from "./rules.ts"

/** The words that change together, in a memory of their own. */
enum Pair {
  FIRST = 0,
  SECOND = 1,
  WORDS = 2,
}
/** The real one looks less often after ten milliseconds. */
const POLL_MS = 1
/** The page asks again for as long as the real one. */
const LOCK_LIMIT_MS = 2000
/** What a call of the page threw, once it had the lock. */
class Refused extends Error {}

/** What everybody does with the lock in hand. */
function change({ memories, note, pause }: Context<TurnsPlan>, steps = 0): void {
  const pair = new Int32Array(memories[1]!)
  note(N.ENTER)
  const [first, second] = [pair[Pair.FIRST]!, pair[Pair.SECOND]!]
  if (first !== second) note(N.TORN, first, second)
  pair[Pair.FIRST] = first + 1
  for (let step = 0; step < steps; step++) pause()
  pair[Pair.SECOND] = first + 1
  note(N.LEAVE)
}
function lockOf({ me, memories, note, atRisk }: Context<TurnsPlan>): SharedLock {
  const lock = new SharedLock(storeWords(memories[0]!), me + 1)
  const asBefore = lock.onRetired
  lock.chaos = atRisk
  lock.onRetired = () => {
    note(N.RETIRED)
    return asBefore()
  }
  return lock
}
function write(context: Context<TurnsPlan>): void {
  const { plan, note } = context
  const lock = lockOf(context)
  for (let step = 0; step < plan.steps; step++) {
    note(N.WANTS)
    lock.take()
    change(context, plan.inside)
    lock.drop()
    note(N.ASIDE)
    lock.stepAside()
    note(N.ON)
  }
}
function want(context: Context<TurnsPlan>): void {
  const { plan, note, pause } = context
  const lock = lockOf(context)
  for (let time = 0; time < plan.times; time++) {
    note(N.WANTS)
    lock.take()
    change(context, plan.inside)
    lock.drop()
    for (let rest = 0; rest < plan.rests; rest++) pause()
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
class Page {
  private readonly files: Files
  private readonly lock: SharedLock
  /** False once the Worker that may end by itself says that it is through. */
  private readonly survival: Promise<boolean>
  constructor(private readonly context: Context<TurnsPlan>) {
    this.files = new Files(context.memories[0]!, AT, PAGE_OWNER + 1)
    this.lock = this.files.lock
    this.lock.mayPark = false
    this.lock.chaos = context.atRisk
    const { nextLook } = SharedLock.prototype
    const { busy } = context.plan
    let asks = 0
    this.lock.nextLook = (begin) => {
      context.note(N.ASKS)
      const next = nextLook.call(this.lock, begin)
      context.note(N.ASKED)
      if (++asks === busy?.asks) context.busy(busy.ms)
      return next
    }
    this.survival = new Promise((resolve) => context.receive(() => resolve(false)))
  }
  async run(): Promise<void> {
    const { calls, rounds, end, lost } = this.context.plan
    const jobs = [this.askAgain(calls, rounds)]
    if (end) jobs.push(this.end(end))
    if (lost !== undefined) jobs.push(this.mayRecover(lost))
    await Promise.all(jobs)
  }
  private async askAgain(calls: readonly PageCall[], rounds: number): Promise<void> {
    for (let round = 0; round < rounds; round++)
      await Promise.all(calls.map((call, i) => this.ask(i, mayGiveUp(call), () => this.make(call))))
  }
  private async ask(
    number: number,
    mayGiveUp: boolean,
    make: () => Promise<boolean>,
  ): Promise<boolean> {
    const { note } = this.context
    note(N.CALLS, number, Number(mayGiveUp))
    const hadLock = await make()
    note(N.OVER, number, Number(hadLock))
    return hadLock
  }
  private readonly changes = (): true => {
    change(this.context)
    this.lock.drop()
    return true
  }
  /** Whether it had the lock. */
  private async make({ what, limitMs }: PageCall): Promise<boolean> {
    if (what === Call.CHANGE) return (await this.lock.whenTaken(this.changes, limitMs)) ?? false
    if (what === Call.FILE) return (await this.files.patient(this.inCall)) === 0
    if (what === Call.POINTLESS)
      return (await this.lock.whenTaken(this.changes, Infinity, () => true)) ?? false
    if (what === Call.LOOKS) return this.look() ?? (await this.lock.again(this.look))
    const refuse = (): never => {
      this.inCall()
      throw new Refused()
    }
    return this.files.patient(refuse).then(
      () => false,
      (error: unknown) => {
        if (error instanceof Refused) return true
        throw error
      },
    )
  }
  private readonly look = (): true | undefined => {
    return this.lock.tryTake() ? this.changes() : undefined
  }
  /** As a call to files does it: it takes the lock by itself, and leaves when somebody else has it. */
  private readonly inCall = (): number => {
    this.lock.take()
    this.changes()
    return 0
  }

  // As `Undertaker` in `burial.ts` does it

  private async end({ who, isTold, afterMs }: End): Promise<void> {
    const { terminate, gone } = this.context
    const { lock } = this
    if (afterMs > 0) await delay(afterMs)
    let isGone = false
    const end = gone(who).then(() => void (isGone = true))
    const mark = (): true => {
      lock.retire(who + 1)
      lock.drop()
      lock.wakeAll()
      return true
    }
    const wasTold =
      isTold && (await this.wait(true, () => lock.whenTaken(mark, LOCK_LIMIT_MS, () => isGone)))
    terminate(who)
    while (wasTold && !isGone) {
      lock.releaseFor(who + 1)
      await Promise.race([end, delay(POLL_MS)])
    }
    await this.recover(who)
  }
  private async mayRecover(who: number): Promise<void> {
    const end = this.context.gone(who).then(() => true)
    if (await Promise.race([end, this.survival])) await this.recover(who)
  }
  /** After its end, whatever that came of. */
  private async recover(who: number): Promise<void> {
    const { gone, note, memories } = this.context
    const pair = new Int32Array(memories[1]!)
    await gone(who)
    const undo = (): true => {
      const isHalf = pair[Pair.FIRST] !== pair[Pair.SECOND]
      if (isHalf) pair[Pair.FIRST] = pair[Pair.SECOND]!
      note(N.RECOVERED, who, Number(isHalf))
      this.lock.drop()
      this.lock.wakeAll()
      note(N.TOLD_ALL, who)
      return true
    }
    if (this.lock.takeOver(who + 1)) return void undo()
    await this.wait(false, () => this.lock.whenTaken(undo))
  }
  /** These count as calls of the page too, after those of the plan. */
  private wait(mayGiveUp: boolean, ask: () => Promise<true | undefined>): Promise<boolean> {
    const number = this.context.plan.calls.length + this.waits++
    return this.ask(number, mayGiveUp, async () => (await ask()) ?? false)
  }
  private waits = 0
}

export const subject: Subject<TurnsPlan> = {
  sizes: [TABLES_BYTES, Pair.WORDS * WORD_BYTES],
  setUp: ([memory]) => formatTables(memory!),
  async act(context) {
    const { me, plan, beMainThread, post } = context
    const page = pageOf(plan)
    if (me === page) {
      beMainThread()
      return new Page(context).run()
    }
    if (me < plan.writers) write(context)
    else want(context)
    if (me === plan.lost) post(page, "through")
  },
  watch: (watching) => new LockWatch(watching),
  check(rules, { plan, memories, notes }) {
    const [first, second] = new Int32Array(memories[1]!)
    check(rules, plan, notes, [first!, second!])
  },
  nameOf: (memory, address) => (memory === 0 ? nameOf(address) : Pair[address]!),
  noteOf: (kind) => Seen[kind] ?? N[kind]!,
}
