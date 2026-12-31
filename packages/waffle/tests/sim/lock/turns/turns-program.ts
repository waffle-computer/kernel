/**
 * Workers that take the lock again and again, others that sleep for it, and a page that asks for it,
 * gives up, and ends one of them. Two words change together under the lock, so whoever comes in while they differ sees a
 * change that is only half done.
 */
import { Condemned } from "../../../../kernel/tables/process.ts"
import { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { Files, SharedLock } from "../../../kernel/core.ts"
import { G, PAGE_OWNER, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { onlyWaits, PairInRust } from "../../rust/core.ts"
import type { Context, Subject, WasmContext } from "../../threads.ts"
import { COUNT, FIRST, isBehindTables, namePair, PairWatch, SECOND, seenBy } from "../pair.ts"
import { AT, formatTables, nameOf, storeWords, TABLES_BYTES } from "../tables.ts"
import { PageInRust } from "./page-in-rust.ts"
import { LOCK_NUMBER } from "../../../../kernel/tables/store.ts"
import { LOCK, Seen } from "../watch.ts"
import { Call, type End, mayGiveUp, N, type PageCall, pageOf, type TurnsPlan } from "./plan.ts"
import { check } from "./rules.ts"

/** The real one looks less often after ten milliseconds. */
const POLL_MS = 1
/** The page asks again for as long as the real one. */
const LOCK_LIMIT_MS = 2000
/** What a call of the page threw, once it had the lock. */
class Refused extends Error {}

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

/** What everybody does with the lock in hand. */
function change({ memories, note, pause }: Context<TurnsPlan>, steps = 0): void {
  const words = new Int32Array(memories[0]!)
  note(N.ENTER)
  const [first, second] = [words[FIRST]!, words[SECOND]!]
  if (first !== second) note(N.TORN, first, second)
  words[FIRST] = first + 1
  for (let step = 0; step < steps; step++) pause()
  words[SECOND] = first + 1
  note(N.LEAVE)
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
const lockOf = (context: Context<TurnsPlan>): SharedLock =>
  listened(new SharedLock(storeWords(context.memories[0]!), context.me + 1), context)
/** A change with a lock of its own. */
function oneChange(context: Context<TurnsPlan>): () => void {
  const lock = lockOf(context)
  return () => {
    lock.take()
    change(context, context.plan.inside)
    lock.drop()
  }
}
/** The same in Rust. It has no pauses in the middle but those of its accesses. */
function oneInRust(context: Context<TurnsPlan>, wasm: WasmContext): () => void {
  const { me, memories } = context
  const kernel = new WorkerInRust(memories[0]!, AT, me)
  listened(kernel.mutex, context)
  onlyWaits(kernel)
  const pair = new PairInRust(kernel, wasm, FIRST * WORD_BYTES, seenBy(me) * WORD_BYTES)
  return () => pair.change()
}
function work(context: Context<TurnsPlan>): void {
  const { plan, me, pause, wasm } = context
  const writer = me < plan.writers
  const changes = writer ? plan.steps : plan.times
  const changeOnce = wasm ? oneInRust(context, wasm) : oneChange(context)
  for (let time = 0; time < changes; time++) {
    try {
      changeOnce()
    } catch (error) {
      // A Worker of the kernel hears it so. One of the files alone never comes back.
      if (error instanceof Condemned) return
      throw error
    }
    if (writer) continue
    for (let rest = 0; rest < plan.rests; rest++) pause()
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
class Page {
  private readonly files: Files | undefined
  private readonly rust: PageInRust | undefined
  private readonly lock: SharedLock
  /** False once the Worker that may end by itself says that it is through. */
  private readonly survival: Promise<boolean>
  /** The number of the call that looks at the lock. */
  private looking = 0
  constructor(private readonly context: Context<TurnsPlan>) {
    if (context.wasm) {
      this.rust = new PageInRust(context, context.wasm)
      this.lock = this.rust.kernel.mutex
    } else {
      this.files = new Files(context.memories[0]!, AT, PAGE_OWNER + 1)
      this.lock = this.files.lock
    }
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
      await Promise.all(calls.map((call, i) => this.ask(i, mayGiveUp(call), () => this.make(call))))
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
  private readonly changes = (): true => {
    change(this.context)
    this.lock.drop()
    return true
  }
  /** Whether it had the lock. */
  private async make(call: PageCall): Promise<boolean> {
    if (this.rust) return this.rust.make(call)
    const { what, limitMs } = call
    if (what === Call.CHANGE) return (await this.lock.whenTaken(this.changes, limitMs)) ?? false
    if (what === Call.FILE) return (await this.files!.patient(this.inCall)) === 0
    if (what === Call.POINTLESS)
      return (await this.lock.whenTaken(this.changes, Infinity, () => true)) ?? false
    if (what === Call.LOOKS) return this.look() ?? (await this.lock.again(this.look))
    const refuse = (): never => {
      this.inCall()
      throw new Refused()
    }
    return this.files!.patient(refuse).then(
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
    const tell = () =>
      this.rust
        ? this.rust.mark(who, LOCK_LIMIT_MS, () => isGone)
        : lock.whenTaken(mark, LOCK_LIMIT_MS, () => isGone)
    const wasTold = isTold && (await this.wait(true, tell))
    terminate(who)
    while (wasTold && !isGone) {
      if (this.rust) this.rust.release(who)
      else lock.releaseFor(who + 1)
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
    const words = new Int32Array(memories[0]!)
    await gone(who)
    const { rust } = this
    if (rust) {
      await this.wait(false, () => rust.recover(who))
      return note(N.TOLD_ALL, who)
    }
    const undo = (): true => {
      const isHalf = words[FIRST] !== words[SECOND]
      if (isHalf) words[FIRST] = words[SECOND]!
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
