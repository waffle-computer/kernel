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
  check as checkFiles,
  Condemned,
  DISK_OWNER,
  Files,
  Head,
  Kernel,
  MAX_WORKERS,
  newStat,
  nextTurn,
  OpenFlag,
  PAGE_OWNER,
  ROOT_INO,
  StoreErrno,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../kernel/core.ts"
import { PairInRust, useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { AT, formatTables, nameOf, storeWords, TABLES_BYTES } from "../tables.ts"
import { tidy } from "../tidy.ts"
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
import { COUNT, FIRST, foundAt, isGuarded, SECOND, seenBy } from "./words.ts"

/** What a Worker does, by its own row. It says itself that it has begun, and the page that it is gone. */
const isState = (address: number): boolean => {
  const word = address - WORKER_BASE
  return word >= 0 && word < MAX_WORKERS * W.WORDS && word % W.WORDS === (W.State as number)
}
const END_OF_TABLES = TABLES_BYTES / WORD_BYTES
/** No Worker has it. */
const NO_BIRTH = 0
/** Writes down every change that needs the lock, whoever makes it, and whatever the program says of itself. */
class LivesWatch extends LockWatch {
  /** What a change in Rust has found in the two words, until it is whole or taken back. Such code can't say anything itself. */
  private found: readonly [first: number, second: number] | undefined
  stored(address: number, _old: number, now: number): void {
    if (isGuarded(address)) this.watching.note(N.STORED, address)
    this.begins(address)
    if (address === COUNT && now === 0) this.ends()
  }
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    this.stored(address, old, now)
  }
  private begins(address: number): void {
    const { watching } = this
    const at = foundAt(address)
    if (at === undefined) return
    this.found = [watching.peek(at), watching.peek(at + 1)]
    watching.note(N.ENTER, ...this.found)
    watching.atRisk()
  }
  /** Nothing is left to undo. The change is made when both words say so. */
  private ends(): void {
    const { found, watching } = this
    this.found = undefined
    if (!found) return
    const [first, second] = found
    if (watching.peek(FIRST) === first + 1 && watching.peek(SECOND) === second + 1)
      watching.note(N.DONE)
  }
}
/** For one that should have ended by itself long ago, and was done before. */
const LONGEST_MS = 10
/** How many files are still to be freed when the page gives up the system. */
const DELETED = 3
/** As in `System`. */
const [LAST_LOCK_MS, SAVE_LIMIT_MS] = [1_000, 10_000] as const

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))
const rest = (ms: number): void => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(WORD_BYTES)), 0, 0, ms)
}

/** What a Worker works with. */
interface Tables {
  readonly kernel: Kernel
  readonly files?: Files | undefined
  /** With the core in Rust. */
  readonly pair?: PairInRust | undefined
}
/** `inside` runs in the middle of the change. */
function change(
  kernel: Kernel,
  { note, atRisk }: Context<LivesPlan>,
  inside: () => void = () => {},
): void {
  kernel.lock()
  const { words } = kernel
  const [first, second] = [words[FIRST]!, words[SECOND]!]
  note(N.ENTER, first, second)
  atRisk()
  kernel.set(FIRST, first + 1)
  kernel.set(SECOND, second + 1)
  inside()
  // The kernel calls this as soon as the change is whole, before it gives the lock back.
  kernel.chaos = () => {
    kernel.chaos = undefined
    note(N.DONE)
  }
  kernel.commit()
}
/** One in which nothing else happens. A Worker makes it in Rust when it has the core in Rust. */
function changeAlone({ kernel, pair }: Tables, context: Context<LivesPlan>): void {
  if (pair) pair.change()
  else change(kernel, context)
}
class Halfway extends Error {}
/** Two open files without a name, as a program has them that nobody else shall find. Each has a page, which is free again after it. */
const NAMELESS = 2
const CONTENTS = new Uint8Array(100).fill(7)
/** Those of ended Workers stay open, because no process has them here. So there may be no room for more, and that is no fault. */
function openNameless(files: Files, me: number): readonly number[] {
  const handles: number[] = []
  for (let i = 0; i < NAMELESS; i++) {
    const path = `/${me}-${i}`
    const handle = files.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o600)
    if (handle === -StoreErrno.NOSPC) break
    if (handle <= 0 || files.unlink(ROOT_INO, path) !== 0) throw new Error(`no file: ${handle}`)
    handles.push(handle)
    const written = files.write(handle, CONTENTS, 0)
    if (written !== CONTENTS.length && written !== -StoreErrno.NOSPC)
      throw new Error(`wrote ${written}`)
  }
  return handles
}
/** Each of its changes, which may close files that nobody names. */
function nextChange(tables: Tables, context: Context<LivesPlan>, frees = false): void {
  const { kernel, files } = tables
  if (!frees || !files) return changeAlone(tables, context)
  const handles = openNameless(files, context.me)
  change(kernel, context, () => {
    for (const handle of handles) files.release(handle)
    context.note(N.FREES)
  })
}
/** As the host looks up a program: it asks again until it need not wait. */
async function load(
  files: Files,
  steps: number,
  { note, wasEnded }: Context<LivesPlan>,
): Promise<void> {
  const found = newStat()
  try {
    for (let i = 0; i < steps; i++) {
      await files.patient(() => files.stat(ROOT_INO, "/", true, found))
      await nextTurn()
    }
  } catch (error) {
    if (wasEnded(error)) return
    if (!(error instanceof Condemned)) throw error
    note(N.STOPPED)
  }
  note(N.LOADED)
}
/** Tidies up after a call that broke down. False when that has broken down too. */
function tidied({ kernel, files }: Tables, context: Context<LivesPlan>): boolean {
  if (!tidy(kernel, context, files)) return false
  context.note(N.TIDIED)
  return true
}
/** A change that is cut off somewhere. */
function cutChange(tables: Tables, cut: Cut, context: Context<LivesPlan>): void {
  const { kernel } = tables
  const { cutOff, wasCutOff, wasEnded } = context
  cutOff(cut.steps)
  try {
    changeAlone(tables, context)
  } catch (error) {
    if (!wasCutOff(error) || wasEnded(error)) throw error
    kernel.chaos = undefined
    if (cut.again !== undefined) cutOff(cut.again)
    if (tidied(tables, context)) return
    // It may have heard there that it has to stop, before it was cut off again. That would hit the change instead.
    cutOff(Infinity)
    // This change finds the lock still taken by this very Worker, and repairs what it has left.
    changeAlone(tables, context)
  } finally {
    cutOff(Infinity)
  }
}
async function work(context: Context<LivesPlan>): Promise<void> {
  const { me, plan, note, receive, atRisk, memories, wasm } = context
  const { number, birth } = await new Promise<Letter>((resolve) =>
    receive((_, data) => resolve(data as Letter)),
  )
  const life = plan.lives[number - 1]![me - actorOf(plan, number, 0)]!
  addFeatures()
  const files = new Files(memories[0]!, AT, number + 1)
  const kernel = new Kernel(memories[0]!, AT, number)
  kernel.handles = files
  kernel.mutex.chaos = files.lock.chaos = atRisk
  if (!kernel.isAllowed(birth)) return note(N.REFUSED)
  if (wasm) useRust(kernel, wasm)
  const pair = wasm && new PairInRust(kernel, wasm, FIRST * WORD_BYTES, seenBy(number) * WORD_BYTES)
  kernel.begin()
  // Both at once, so that somebody waits for either when it fails. Bun's test runner ends a thread for an error that nobody hears.
  await Promise.all([
    life.loads && load(files, life.loads, context),
    changeAll({ kernel, files, pair }, life, context),
  ])
}
/** All its changes, or as many as it gets to make. */
async function changeAll(
  tables: Tables,
  { times, cut, restMs, frees, loads }: Life,
  context: Context<LivesPlan>,
): Promise<void> {
  const { note, wasEnded } = context
  try {
    for (let i = 0; i < times; i++) {
      if (cut?.change === i) cutChange(tables, cut, context)
      else nextChange(tables, context, frees)
      rest(restMs)
      if (loads) await nextTurn()
    }
  } catch (error) {
    const isTold = error instanceof Condemned
    if (!isTold && !wasEnded(error)) throw error
    if (isTold) note(N.STOPPED)
    // The host does so after every error, also after the one that tells this Worker to stop.
    tables.kernel.chaos = undefined
    tidied(tables, context)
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
  private readonly files: PageFiles
  private births = NO_BIRTH
  constructor(private readonly context: Context<LivesPlan>) {
    const memory = context.memories[0]!
    addFeatures()
    this.kernel = new Kernel(memory, AT, PAGE_OWNER)
    const files = new PageFiles(memory, AT, new LastCalls(SAVE_LIMIT_MS))
    this.files = files
    watchesFor(this.kernel, files)
    this.kernel.mutex.mayPark = false
    this.kernel.mutex.chaos = files.lock.chaos = context.atRisk
    if (context.wasm) useRustInPage(this.kernel, context.wasm)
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
    const { plan, terminate, note } = this.context
    terminate(actor, plan.lives.flat()[actor - 1]!.goesOn)
    note(N.TERMINATED, actor)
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
    const { plan, note, isGone } = this.context
    const { kernel, undertaker } = this
    await delay(afterMs)
    note(N.GIVES_UP)
    undertaker.isOver = true
    const dismiss = (): true => {
      kernel.dismissAll()
      note(N.GIVEN_UP)
      return true
    }
    const isWhole = await kernel.whenFree(dismiss, LAST_LOCK_MS)
    for (let actor = 1; actor < diskActor(plan); actor++) if (!isGone(actor)) this.terminate(actor)
    if (isWhole) await this.closeVolume()
  }
  /** Deleted files are freed one after the other, each in a change. The Workers may still be there. */
  private async closeVolume(): Promise<void> {
    const { kernel, files, context } = this
    await files.reapLater()
    for (let i = 0; i < DELETED; i++)
      await kernel.whenTaken(() => change(kernel, context), LAST_LOCK_MS)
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
  watch: (watching) => new LivesWatch(watching),
  // To undo what one Worker has done, the page reads all tables of the kernel. Nobody else uses the other words here. And behind the
  // tables each Worker has some room for its calls in Rust.
  isQuiet: (_memory, address) =>
    (address < AT.base || address >= END_OF_TABLES) &&
    address !== FIRST &&
    address !== SECOND &&
    !isState(address) &&
    foundAt(address) === undefined,
  check(rules, { plan, memories: [memory], notes }) {
    const kernel = new Kernel(memory!, AT, PAGE_OWNER)
    const w = storeWords(memory!)
    check(rules, notes, {
      plan,
      pair: [kernel.words[FIRST]!, kernel.words[SECOND]!],
      noted: w[Head.UNDO]!,
      names: w[Head.NAMES]!,
      audit: () =>
        kernel
          .audit()
          .concat(w[Head.LOCK] === 0 ? checkFiles(new Files(memory!, AT, PAGE_OWNER + 1)) : []),
    })
  },
  nameOf(_memory, address) {
    if (address === FIRST) return "first"
    return address === SECOND ? "second" : nameOf(address)
  },
  noteOf: (kind) => Seen[kind] ?? N[kind]!,
}
