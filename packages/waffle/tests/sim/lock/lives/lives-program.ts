/**
 * The kernel's lock and its undo log, with the page's own way to end Workers. Numbers are given away again and again, somebody
 * ends or breaks down at any step, and the disk Worker wants the lock too. There are no programs: Workers only change two words together.
 */
import { watchesFor } from "../../../../kernel/core-install.ts"
import { addFeatures } from "../../../../kernel/features.ts"
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { LastCalls } from "../../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../../kernel/page/page-files.ts"
import {
  BLOCK_BYTES,
  Condemned,
  DISK_OWNER,
  Files,
  Head,
  Kernel,
  MAX_WORKERS,
  PAGE_OWNER,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../kernel/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { AT, formatTables, nameOf, storeWords, TABLES_BYTES } from "../tables.ts"
import { LockWatch, Seen } from "../watch.ts"
import {
  actorOf,
  type Cut,
  diskActor,
  End,
  type Letter,
  type Life,
  type LivesPlan,
  N,
  PAGE,
} from "./plan.ts"
import { check } from "./rules.ts"

/** Words of the last block of memory, which nobody asks for here. They only change together. */
const FIRST = (AT.blockBytes + (AT.blocks - 1) * BLOCK_BYTES) / WORD_BYTES
const SECOND = FIRST + 1
/** What a Worker does, by its own row. It says itself that it has begun, and the page that it is gone. */
const isState = (address: number): boolean => {
  const word = address - WORKER_BASE
  return word >= 0 && word < MAX_WORKERS * W.WORDS && word % W.WORDS === (W.State as number)
}
/** No Worker has it. */
const NO_BIRTH = 0
/** For one that should have ended by itself long ago, and was done before. */
const LONGEST_MS = 10
/** As in `System`. */
const [LAST_LOCK_MS, SAVE_LIMIT_MS] = [1_000, 10_000] as const

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
const rest = (ms: number): void => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(WORD_BYTES)), 0, 0, ms)
}

function change(kernel: Kernel, { note, atRisk }: Context<LivesPlan>): void {
  kernel.lock()
  const { words } = kernel
  const [first, second] = [words[FIRST]!, words[SECOND]!]
  note(N.ENTER, first, second)
  atRisk()
  kernel.set(FIRST, first + 1)
  kernel.set(SECOND, second + 1)
  // The kernel calls this as soon as the change is whole, before it gives the lock back.
  kernel.chaos = () => {
    kernel.chaos = undefined
    note(N.DONE)
  }
  kernel.commit()
}
class Halfway extends Error {}
/** What `Host.conclude` does after a call that broke down. False when that has broken down too. */
function tidied(kernel: Kernel, { note, wasCutOff }: Context<LivesPlan>): boolean {
  try {
    kernel.abandon()
  } catch (error) {
    if (wasCutOff(error)) return false
    throw error
  }
  note(N.TIDIED)
  return true
}
/** A change that is cut off somewhere. */
function cutChange(kernel: Kernel, cut: Cut, context: Context<LivesPlan>): void {
  const { cutOff, wasCutOff } = context
  cutOff(cut.steps)
  try {
    change(kernel, context)
  } catch (error) {
    if (!wasCutOff(error)) throw error
    kernel.chaos = undefined
    if (cut.again !== undefined) cutOff(cut.again)
    // The next change finds the lock still taken by this very Worker, and repairs what it has left.
    if (!tidied(kernel, context)) change(kernel, context)
  } finally {
    cutOff(Infinity)
  }
}
async function work(context: Context<LivesPlan>): Promise<void> {
  const { me, plan, note, receive, atRisk, memories } = context
  const { number, birth } = await new Promise<Letter>((resolve) =>
    receive((_, data) => resolve(data as Letter)),
  )
  const life = plan.lives[number - 1]![me - actorOf(plan, number, 0)]!
  addFeatures()
  const kernel = new Kernel(memories[0]!, AT, number)
  kernel.mutex.chaos = atRisk
  if (!kernel.isAllowed(birth)) return note(N.REFUSED)
  kernel.begin()
  try {
    for (let i = 0; i < life.times; i++) {
      if (life.cut?.change === i) cutChange(kernel, life.cut, context)
      else change(kernel, context)
      rest(life.restMs)
    }
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
    note(N.STOPPED)
  }
}

/** The disk Worker changes names that readers without the lock look at, so it has no undo log. The word is odd meanwhile. */
function save({ plan, memories, note, atRisk }: Context<LivesPlan>): void {
  const { lock, w } = new Files(memories[0]!, AT, DISK_OWNER + 1)
  const all = new Int32Array(memories[0]!)
  lock.chaos = atRisk
  const { times, restMs } = plan.disk!
  for (let i = 0; i < times; i++) {
    lock.take()
    note(N.ENTER, all[FIRST], all[SECOND])
    Atomics.store(w, Head.NAMES, w[Head.NAMES]! + 1)
    Atomics.store(w, Head.NAMES, w[Head.NAMES]! + 1)
    note(N.DONE)
    lock.drop()
    lock.stepAside()
    rest(restMs)
  }
}

/** What `System` does with the lock. */
class Page {
  private readonly kernel: Kernel
  private readonly undertaker: Undertaker
  private births = NO_BIRTH
  constructor(private readonly context: Context<LivesPlan>) {
    const memory = context.memories[0]!
    addFeatures()
    this.kernel = new Kernel(memory, AT, PAGE_OWNER)
    const files = new PageFiles(memory, AT, new LastCalls(SAVE_LIMIT_MS))
    watchesFor(this.kernel, files)
    this.kernel.mutex.mayPark = false
    this.kernel.mutex.chaos = context.atRisk
    this.undertaker = new Undertaker(this.kernel, files)
  }
  async run(): Promise<void> {
    const { lives, disk, stopMs, throwsMs } = this.context.plan
    const tasks = lives.map((own, i) => this.useNumber(i + 1, own))
    if (disk?.afterSteps !== undefined) tasks.push(this.loseDisk(disk.afterSteps))
    if (stopMs !== undefined) tasks.push(this.giveUp(stopMs))
    if (throwsMs !== undefined) tasks.push(this.throwHalfway(throwsMs))
    await Promise.all(tasks)
  }
  private async useNumber(number: number, lives: readonly Life[]): Promise<void> {
    const { plan, post } = this.context
    for (const [i, life] of lives.entries()) {
      if (this.undertaker.isOver) return
      const actor = actorOf(plan, number, i)
      const letter: Letter = { number, birth: ++this.births }
      this.kernel.allow(number, letter.birth)
      post(actor, letter)
      if (life.end !== End.NEVER) await this.end(number, actor, life)
    }
  }
  private terminate(actor: number): void {
    this.context.terminate(actor)
    this.context.note(N.TERMINATED, actor)
  }
  /** As `System.kill` does it. */
  private async end(number: number, actor: number, life: Life): Promise<void> {
    const { note, gone, isGone, doom } = this.context
    const { kernel, undertaker } = this
    const target = {
      worker: { terminate: () => this.terminate(actor) } as unknown as Worker,
      number,
      gone: gone(actor),
    }
    if (life.end === End.ALONE) {
      doom(actor, life.afterSteps)
      await Promise.race([target.gone, delay(LONGEST_MS)])
    } else await delay(life.afterMs)
    note(N.ENDS, actor, number)
    // Whoever finds it gone from here on knows that it changes nothing any more.
    kernel.allow(number, NO_BIRTH)
    if (life.end !== End.MARKED && !isGone(actor)) this.terminate(actor)
    const { undone } = await (life.end === End.MARKED
      ? undertaker.condemn(target)
      : undertaker.find(target))
    // Nobody gets this number again in a system that was given up.
    if (!undertaker.isOver) note(N.FREED, actor, number, undone)
  }
  private async loseDisk(afterSteps: number): Promise<void> {
    const { plan, note, terminate, gone, doom } = this.context
    const disk = diskActor(plan)
    doom(disk, afterSteps)
    // It may be done before that.
    void delay(LONGEST_MS).then(() => terminate(disk))
    await gone(disk)
    await this.undertaker.loseDisk(DISK_OWNER)
    note(N.DISK_LOST, disk)
  }
  /** What it throws comes out at the call, with nothing changed and the lock given back. */
  private async throwHalfway(afterMs: number): Promise<void> {
    const { note } = this.context
    const { kernel, undertaker } = this
    const { words } = kernel
    await delay(afterMs)
    if (undertaker.isOver) return
    const half = (): never => {
      note(N.ENTER, words[FIRST], words[SECOND])
      kernel.set(FIRST, words[FIRST]! + 1)
      note(N.THROWS)
      throw new Halfway()
    }
    try {
      await kernel.whenTaken(half, Infinity, () => undertaker.isOver)
    } catch (error) {
      if (!(error instanceof Halfway)) throw error
      note(N.TIDIED)
    }
  }
  /** As `System.stop` does it. The change takes the lock by itself. */
  private async giveUp(afterMs: number): Promise<void> {
    const { plan, note, terminate, isGone } = this.context
    const { kernel, undertaker } = this
    await delay(afterMs)
    note(N.GIVES_UP)
    undertaker.isOver = true
    const dismiss = (): void => {
      kernel.dismissAll()
      note(N.GIVEN_UP)
    }
    await kernel.whenFree(dismiss, LAST_LOCK_MS)
    for (let actor = 1; actor < diskActor(plan); actor++) if (!isGone(actor)) terminate(actor)
  }
}

export const subject: Subject<LivesPlan> = {
  sizes: [TABLES_BYTES],
  setUp: ([memory]) => formatTables(memory!),
  act(context) {
    const { me, plan, beMainThread } = context
    if (plan.disk && me === diskActor(plan)) return save(context)
    if (me !== PAGE) return work(context)
    beMainThread()
    return new Page(context).run()
  },
  watch: (watching) => new LockWatch(watching),
  // To undo what one Worker has done, the page reads all tables of the kernel. Nobody else uses the other words here.
  isQuiet: (_memory, address) =>
    address < AT.base && address !== FIRST && address !== SECOND && !isState(address),
  check(rules, { plan, memories: [memory], notes }) {
    const kernel = new Kernel(memory!, AT, PAGE_OWNER)
    const w = storeWords(memory!)
    check(rules, notes, {
      plan,
      pair: [kernel.words[FIRST]!, kernel.words[SECOND]!],
      noted: w[Head.UNDO]!,
      names: w[Head.NAMES]!,
      audit: () => kernel.audit(),
    })
  },
  nameOf(_memory, address) {
    if (address === FIRST) return "first"
    return address === SECOND ? "second" : nameOf(address)
  },
  noteOf: (kind) => Seen[kind] ?? N[kind]!,
}
