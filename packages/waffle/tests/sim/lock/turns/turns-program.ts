/**
 * Workers that take the lock again and again, others that sleep for it, and a page that asks for it,
 * gives up, and ends one of them. Two words change together under the lock, so whoever comes in while they differ sees a
 * change that is only half done.
 */
import { Condemned } from "../../../../kernel/tables/process.ts"
import { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { SharedLock } from "../../../../kernel/tables/shared-lock.ts"
import { G, PAGE_OWNER, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { onlyWaits, PairInRust } from "../../rust/core.ts"
import { type Context, needed, type Subject } from "../../threads.ts"
import { COUNT, FIRST, isBehindTables, namePair, PairWatch, SECOND, seenBy } from "../pair.ts"
import { AT, formatTables, nameOf, TABLES_BYTES } from "../tables.ts"
import { PageInRust } from "./page-in-rust.ts"
import { LOCK_NUMBER } from "../../../../kernel/tables/store.ts"
import { LOCK, Seen } from "../watch.ts"
import { type End, mayGiveUp, N, type PageCall, pageOf, type TurnsPlan } from "./plan.ts"
import { check } from "./rules.ts"

/** The real one looks less often after ten milliseconds. */
const POLL_MS = 1
/** The page asks again for as long as the real one. */
const LOCK_LIMIT_MS = 2000
/** What a change in Rust would say of itself. */
class TurnsWatch extends PairWatch {
  private gone = 0
  private logged = 0
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address !== LOCK || (now & LOCK_NUMBER) !== PAGE_OWNER + 1) return
    if ((old & LOCK_NUMBER) === (now & LOCK_NUMBER)) return
    this.gone = (old & LOCK_NUMBER) - 1
    this.logged = this.watching.peek(COUNT)
  }
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === G.LocksRecovered)
      this.watching.note(N.RECOVERED, this.gone, Number(this.logged !== 0))
  }

  protected override enters(first: number, second: number): void {
    const { watching } = this
    watching.note(N.ENTER)
    if (first !== second) watching.note(N.TORN, first, second)
  }
  protected override leaves(): void {
    this.watching.note(N.LEAVE)
  }
}

/** Says when this Worker hears that it was told to stop. */
function listened(lock: SharedLock, { note, atRisk }: Context<TurnsPlan>): SharedLock {
  const asBefore = lock.onRetired
  lock.chaos = atRisk
  lock.onRetired = () => {
    note(N.RETIRED)
    return asBefore()
  }
  return lock
}
/** A change. It has no pauses in the middle but those of its accesses. */
function oneChange(context: Context<TurnsPlan>): () => void {
  const { me, memories, wasm } = context
  const kernel = new WorkerInRust(memories[0]!, AT, me)
  listened(kernel.mutex, context)
  onlyWaits(kernel)
  const pair = new PairInRust(kernel, needed(wasm), FIRST * WORD_BYTES, seenBy(me) * WORD_BYTES)
  return () => pair.change()
}
function work(context: Context<TurnsPlan>): void {
  const { plan, me, pause } = context
  const writer = me < plan.writers
  const changes = writer ? plan.steps : plan.times
  const changeOnce = oneChange(context)
  for (let time = 0; time < changes; time++) {
    try {
      changeOnce()
    } catch (error) {
      if (error instanceof Condemned) return
      throw error
    }
    if (writer) continue
    for (let rest = 0; rest < plan.rests; rest++) pause()
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
class Page {
  private readonly rust: PageInRust
  private readonly lock: SharedLock
  /** False once the Worker that may end by itself says that it is through. */
  private readonly survival: Promise<boolean>
  /** The number of the call that looks at the lock. */
  private looking = 0
  constructor(private readonly context: Context<TurnsPlan>) {
    this.rust = new PageInRust(context, needed(context.wasm))
    this.lock = this.rust.kernel.mutex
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
      const call = this.looking
      return next.then(() => {
        this.looking = call
        context.note(N.LOOKS, call)
      })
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
      await Promise.all(
        calls.map((call, i) => this.ask(i, mayGiveUp(call), () => this.rust.make(call))),
      )
  }
  private async ask(
    number: number,
    mayGiveUp: boolean,
    make: () => Promise<boolean>,
  ): Promise<boolean> {
    const { note } = this.context
    note(N.CALLS, number, Number(mayGiveUp))
    this.looking = number
    const hadLock = await make()
    note(N.OVER, number, Number(hadLock))
    return hadLock
  }
  // As `Undertaker` in `burial.ts` does it

  private async end({ who, isTold, afterMs }: End): Promise<void> {
    const { terminate, gone } = this.context
    const { rust } = this
    if (afterMs > 0) await delay(afterMs)
    let isGone = false
    const end = gone(who).then(() => void (isGone = true))
    const tell = () => rust.mark(who, LOCK_LIMIT_MS, () => isGone)
    const wasTold = isTold && (await this.wait(true, tell))
    terminate(who)
    while (wasTold && !isGone) {
      rust.release(who)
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
    const { gone, note } = this.context
    await gone(who)
    await this.wait(false, () => this.rust.recover(who))
    note(N.TOLD_ALL, who)
  }
  /** These count as calls of the page too, after those of the plan. */
  private wait(mayGiveUp: boolean, ask: () => Promise<true | undefined>): Promise<boolean> {
    const number = this.context.plan.calls.length + this.waits++
    return this.ask(number, mayGiveUp, async () => (await ask()) ?? false)
  }
  private waits = 0
}

export const subject: Subject<TurnsPlan> = {
  sizes: [TABLES_BYTES],
  setUp: ([memory]) => formatTables(memory!),
  async act(context) {
    const { me, plan, beMainThread, post } = context
    const page = pageOf(plan)
    if (me === page) {
      beMainThread()
      return new Page(context).run()
    }
    work(context)
    if (me === plan.lost) post(page, "through")
  },
  watch: (watching) => new TurnsWatch(watching),
  isQuiet: (_memory, address) => isBehindTables(address),
  check(rules, { plan, memories: [memory], notes }) {
    const words = new Int32Array(memory!)
    check(rules, plan, notes, [words[FIRST]!, words[SECOND]!])
  },
  nameOf: (_memory, address) => namePair(address) ?? nameOf(address),
  noteOf: (kind) => Seen[kind] ?? N[kind]!,
}
