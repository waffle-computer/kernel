/**
 * The kernel's lock and its undo log, with the page's own way to end Workers. Numbers are given away again and again, somebody
 * ends or breaks down at any step, and the disk Worker wants the lock too. There are no programs: Workers only change two words together.
 */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { LastCalls } from "../../../../kernel/page/own/last-calls.ts"
import { dismissAll, dismissLate, LAST_LOCK_MS } from "../../../../kernel/page/own/last-lock.ts"
import { pageFiles, type PageFiles } from "../../../../kernel/page/page-files.ts"
import { check as checkFiles } from "../../../kernel/audit/store.ts"
import { Condemned } from "../../../../kernel/tables/process.ts"
import {
  DISK_OWNER,
  MAX_WORKERS,
  PAGE_OWNER,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../../kernel/tables/layout.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import { Files, Kernel } from "../../../kernel/core.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { nextTurn } from "../../../../kernel/tables/sleep.ts"
import { hostOf } from "../../parts/host.ts"
import { freeDeleted, onlyWaits, PairInRust, useRust, pageInRust } from "../../rust/core.ts"
import { FilesInRust } from "../../rust/worker-files.ts"
import type { Context, Subject, WasmContext } from "../../threads.ts"
import { FIRST, foundAt, isBehindTables, namePair, PairWatch, SECOND, seenBy } from "../pair.ts"
import { rest } from "../rest.ts"
import { AT, formatTables, nameOf, storeWords, TABLES_BYTES } from "../tables.ts"
import { tidy } from "../tidy.ts"
import { LOCK, Seen } from "../watch.ts"
import { bringPrograms, FilesInTypeScript, installProgram, keptIn, openIn } from "./files.ts"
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
import { handleAt, isGuarded } from "./words.ts"
import { auditKernel } from "../../../kernel/audit/kernel.ts"

/** What a Worker does, by its own row. It says itself that it has begun, and the page that it is gone. */
const isState = (address: number): boolean => {
  const word = address - WORKER_BASE
  return word >= 0 && word < MAX_WORKERS * W.WORDS && word % W.WORDS === (W.State as number)
}
/** No Worker has it. */
const NO_BIRTH = 0
/** Writes down every change that needs the lock, whoever makes it, and whatever the program says of itself. */
class LivesWatch extends PairWatch {
  override wakes(address: number, actors: readonly number[]): void {
    if (address === LOCK) this.watching.note(N.NOTIFIES)
    super.wakes(address, actors)
  }
  override stored(address: number, old: number, now: number): void {
    if (isGuarded(address)) this.watching.note(N.STORED, address)
    const handle = handleAt(address)
    if (handle > 0 && old === 0) this.watching.note(N.OPENS, handle)
    super.stored(address, old, now)
  }
  protected override enters(first: number, second: number): void {
    this.watching.note(N.ENTER, first, second)
  }
  protected override leaves(): void {
    this.watching.note(N.DONE)
  }
}
/** For one that should have ended by itself long ago, and was done before. */
const LONGEST_MS = 10
/** How many files are still to be freed when the page gives up the system. */
const DELETED = 3
/** As in `System`. */
const SAVE_LIMIT_MS = 10_000

const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))

/** Installed only by the TypeScript entry point, before the first Kernel is made. */
let addFeatures: () => void
let watchesFor: (kernel: Kernel, files: Files) => void
export function useFeatures(add: typeof addFeatures, watch: typeof watchesFor): void {
  addFeatures = add
  watchesFor = watch
}

/** What a Worker works with. */
type Tables =
  | { readonly kernel: Kernel; readonly files: FilesInTypeScript; readonly rust?: undefined }
  | { readonly kernel: WorkerInRust; readonly files?: undefined; readonly rust: InRust }
/** With the core in Rust. */
interface InRust {
  readonly pair: PairInRust
  readonly files: FilesInRust
}
const nothing = (): void => {}
/** `inside` runs in the middle of the change, and `done` when it is whole. */
function change(
  kernel: Kernel,
  { note, atRisk }: Context<LivesPlan>,
  inside: () => void = nothing,
  done: () => void = nothing,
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
    done()
  }
  kernel.commit()
}
/** One in which nothing else happens. With the core in Rust a Worker makes it there. */
function changeAlone({ kernel, rust }: Tables, context: Context<LivesPlan>): void {
  if (rust) return rust.pair.change()
  change(kernel, context)
}
class Halfway extends Error {}
/** Each of its changes, which may close files that nobody names. In Rust one that is refused comes before each of the others. */
function nextChange(
  tables: Tables,
  context: Context<LivesPlan>,
  frees = false,
  done?: () => void,
): void {
  const { kernel, files, rust } = tables
  if (!frees) {
    rust?.pair.refuse()
    return changeAlone(tables, context)
  }
  if (rust) return changeAndFree(rust, context, done)
  const handles = files.openNameless(context.me)
  const close = (): void => {
    for (const handle of handles) files.files.release(handle)
    context.note(N.FREES)
  }
  change(kernel, context, close, done)
}
/** The core in Rust says that the change is whole when the call is over. */
function changeAndFree({ pair, files }: InRust, context: Context<LivesPlan>, done = nothing): void {
  const handles = files.openNameless(context.me)
  const [one = 0, other = 0] = handles
  files.closeIn(() => {
    pair.changeAndClose(one, other)
    context.note(N.FREES)
    done()
  })
}
/**
 * The one that breaks down. One that closes files may do so while it still opens them. In Rust every other one of the rest is one
 * that is refused.
 */
function changeUntilCut(
  tables: Tables,
  cut: Cut,
  context: Context<LivesPlan>,
  frees: boolean | undefined,
): void {
  if (frees)
    return nextChange(tables, context, frees, () => {
      if (cut.whenDone) context.cutOff(cut.steps)
    })
  if (tables.rust && cut.change % 2 === 1) return tables.rust.pair.refuse()
  changeAlone(tables, context)
}
/** Tidies up after a call that broke down. False when that has broken down too. */
function tidied({ kernel, files, rust }: Tables, context: Context<LivesPlan>): boolean {
  const say = (): void => context.note(N.TIDIED)
  if (context.plan.asks) context.note(N.ASKS, kernel.worker + 1)
  files?.endWait()
  if (!tidy(kernel, context, rust?.files ?? files, say)) return false
  say()
  return true
}
/** A change that is cut off somewhere. */
function cutChange(
  tables: Tables,
  cut: Cut,
  context: Context<LivesPlan>,
  frees: boolean | undefined,
): void {
  const { kernel } = tables
  const { plan, cutOff, wasCutOff, wasEnded } = context
  if (!cut.whenDone) cutOff(cut.steps)
  try {
    changeUntilCut(tables, cut, context, frees)
  } catch (error) {
    if (!wasCutOff(error) || wasEnded(error)) throw error
    if (kernel instanceof Kernel) kernel.chaos = undefined
    if (cut.again !== undefined) cutOff(cut.again)
    if (tidied(tables, context)) return
    // It may have heard there that it has to stop, before it was cut off again. That would hit the change instead.
    cutOff(Infinity)
    if (plan.asks) kernel.heed()
    // This change finds the lock still taken by this very Worker, and repairs what it has left. One that is refused would do that
    // by itself, with whatever the core does here.
    changeAlone(tables, context)
  } finally {
    cutOff(Infinity)
  }
}
const pairIn = (kernel: TableOwner, wasm: WasmContext): PairInRust =>
  new PairInRust(kernel, wasm, FIRST * WORD_BYTES, seenBy(kernel.worker) * WORD_BYTES)
function inRust(kernel: WorkerInRust, wasm: WasmContext): InRust {
  useRust(kernel, wasm)
  return { pair: pairIn(kernel, wasm), files: new FilesInRust(kernel, wasm) }
}
function inTypeScript(kernel: Kernel, { memories, atRisk }: Context<LivesPlan>): FilesInTypeScript {
  addFeatures()
  const files = new Files(memories[0]!, AT, kernel.worker + 1)
  kernel.handles = files
  files.lock.chaos = atRisk
  return new FilesInTypeScript(files)
}
/** Says when a call hears that this Worker has to stop. `heed` only asks that, and what tidies up after a call may still have the lock. */
function listen(
  kernel: TableOwner,
  files: Files | undefined,
  note: Context<LivesPlan>["note"],
): void {
  let isAsking = false
  const heed = kernel.heed.bind(kernel)
  kernel.heed = () => {
    isAsking = true
    try {
      heed()
    } finally {
      isAsking = false
    }
  }
  for (const lock of [kernel.mutex, files?.lock]) {
    if (!lock) continue
    const asBefore = lock.onRetired
    lock.onRetired = () => {
      if (!isAsking) note(N.HEARS)
      return asBefore()
    }
  }
}
async function work(context: Context<LivesPlan>): Promise<void> {
  const { me, plan, note, receive, atRisk, memories, wasm } = context
  const { number, birth } = await new Promise<Letter>((resolve) =>
    receive((_, data) => resolve(data as Letter)),
  )
  const life = plan.lives[number - 1]![me - actorOf(plan, number, 0)]!
  const kernel = wasm
    ? new WorkerInRust(memories[0]!, AT, number)
    : new Kernel(memories[0]!, AT, number)
  kernel.mutex.chaos = atRisk
  if (!kernel.isAllowed(birth)) return note(N.REFUSED)
  const tables: Tables =
    kernel instanceof Kernel
      ? { kernel, files: inTypeScript(kernel, context) }
      : { kernel, rust: inRust(kernel, wasm!) }
  listen(kernel, tables.files?.files, note)
  hostOf(kernel).begin()
  // Both at once, so that somebody waits for either when it fails. Bun's test runner ends a thread for an error that nobody hears.
  await Promise.all([
    life.loads && bringPrograms(tables.rust?.files ?? tables.files!, life, context),
    changeAll(tables, life, context),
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
      if (cut?.change === i) cutChange(tables, cut, context, frees)
      else nextChange(tables, context, frees)
      rest(restMs)
      if (loads) await nextTurn()
    }
  } catch (error) {
    const isTold = error instanceof Condemned
    if (!isTold && !wasEnded(error)) throw error
    if (isTold) note(N.STOPPED)
    // This comes after every error, also after the one that tells this Worker to stop.
    if (tables.kernel instanceof Kernel) tables.kernel.chaos = undefined
    tidied(tables, context)
  }
}

/** The disk Worker changes names that readers without the lock look at. The word is odd meanwhile. */
function save(context: Context<LivesPlan>): void {
  const { plan, wasm } = context
  const changeOnce = wasm ? diskInRust(context, wasm) : diskInTypeScript(context)
  const { times, restMs } = plan.disk!
  for (let i = 0; i < times; i++) {
    changeOnce()
    rest(restMs)
  }
}

function diskInTypeScript(context: Context<LivesPlan>): () => void {
  const files = new Files(context.memories[0]!, AT, DISK_OWNER + 1)
  files.lock.chaos = context.atRisk
  return () => changeNames(files, context)
}
/** In TypeScript it has no undo log for that. */
function changeNames({ lock, w }: Files, { memories, note }: Context<LivesPlan>): void {
  const all = new Int32Array(memories[0]!)
  lock.take()
  note(N.ENTER, all[FIRST], all[SECOND])
  Atomics.store(w, Head.NAMES, w[Head.NAMES]! + 1)
  Atomics.store(w, Head.NAMES, w[Head.NAMES]! + 1)
  note(N.DONE)
  lock.drop()
}
function diskInRust({ memories, atRisk }: Context<LivesPlan>, wasm: WasmContext): () => void {
  const kernel = new TableOwner(memories[0]!, AT, DISK_OWNER)
  onlyWaits(kernel)
  kernel.mutex.chaos = atRisk
  const pair = pairIn(kernel, wasm)
  return () => pair.changeNames()
}

/** Says when every Worker is told to stop. Nobody else goes on between that and the note. */
function noteDismissal(kernel: PageOwner, note: Context<LivesPlan>["note"]): void {
  const dismissAll = kernel.dismissAll.bind(kernel)
  kernel.dismissAll = () => {
    dismissAll()
    note(N.GIVEN_UP)
  }
}
/** What `System` does with the lock. */
class Page {
  private readonly kernel: PageOwner
  private readonly undertaker: Undertaker
  private readonly files: PageFiles
  /** With the core in Rust. */
  private readonly pair: PairInRust | undefined
  private births = NO_BIRTH
  /** The system stops, and a Worker that is buried from here on isn't used again. */
  private isGivenUp = false
  /** By its number the actor of each Worker that nobody has begun to end. */
  private readonly remotes = new Map<number, number>()
  private inherited: Promise<unknown> | undefined
  constructor(private readonly context: Context<LivesPlan>) {
    const { memories, wasm, atRisk, note } = context
    const memory = memories[0]!
    const lastCalls = new LastCalls(SAVE_LIMIT_MS)
    if (wasm) {
      const kernel = pageInRust(memory, AT, wasm)
      this.kernel = kernel
      this.files = pageFiles(memory, AT, lastCalls, kernel.page.files)
      this.pair = pairIn(kernel, wasm)
    } else {
      const kernel = new Kernel(memory, AT, PAGE_OWNER)
      const files = pageFiles(memory, AT, lastCalls)
      kernel.mutex.mayPark = false
      addFeatures()
      watchesFor(kernel, files)
      kernel.handles = files
      this.kernel = kernel
      this.files = files
    }
    this.kernel.mutex.chaos = this.files.lock.chaos = atRisk
    noteDismissal(this.kernel, note)
    this.undertaker = new Undertaker(this.kernel)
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
      if (this.isGivenUp) return
      const actor = actorOf(plan, number, i)
      const letter: Letter = { number, birth: ++this.births }
      hostOf(this.kernel).allow(number, letter.birth)
      this.remotes.set(number, actor)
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
    this.remotes.delete(number)
    // Whoever finds it gone from here on knows that it changes nothing any more.
    hostOf(kernel).allow(number, NO_BIRTH)
    if (life.end !== End.MARKED && !isGone(actor)) this.terminate(actor)
    const { undone } = await (life.end === End.MARKED
      ? undertaker.condemn(target)
      : undertaker.find(target))
    // Nobody gets this number again in a system that was given up.
    if (!this.isGivenUp) note(N.FREED, actor, number, undone)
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
    const { kernel, pair } = this
    const { words } = kernel
    await delay(afterMs)
    if (this.isGivenUp) return
    const isPointless = (): boolean => this.isGivenUp
    const half = (kernel: Kernel): never => {
      note(N.ENTER, words[FIRST], words[SECOND])
      kernel.set(FIRST, words[FIRST]! + 1)
      note(N.THROWS)
      throw new Halfway()
    }
    try {
      if (kernel instanceof Kernel)
        await kernel.whenTaken(() => half(kernel), Infinity, isPointless)
      else await kernel.whenFree(() => pair!.breakOff(() => note(N.THROWS)), Infinity, isPointless)
    } catch (error) {
      if (!(error instanceof Halfway || error instanceof WebAssembly.RuntimeError)) throw error
      note(N.TIDIED)
    }
  }
  /** As `System.stop` does it. */
  private async giveUp(afterMs: number): Promise<void> {
    await delay(afterMs)
    this.context.note(N.GIVES_UP)
    this.undertaker.isEnding = this.isGivenUp = true
    try {
      await this.saveLast()
    } finally {
      this.undertaker.stopWaiting()
    }
    await this.inherited
  }
  private async saveLast(): Promise<void> {
    const { plan, isGone } = this.context
    const { kernel, remotes } = this
    let isWhole = await dismissAll(kernel)
    if (!isWhole) for (const number of remotes.keys()) hostOf(kernel).allow(number, NO_BIRTH)
    for (let actor = 1; actor < diskActor(plan); actor++) if (!isGone(actor)) this.terminate(actor)
    if (!isWhole) this.inherited = this.inheritAll()
    if (!isWhole) isWhole = await this.getLockBack()
    if (isWhole) await this.closeVolume()
  }
  private getLockBack(): Promise<boolean> {
    this.context.note(N.WAITS_AGAIN)
    return dismissLate(this.kernel, SAVE_LIMIT_MS)
  }
  /** Each Worker that is gone gives back what it had. Those that `end` has begun with are buried there. */
  private inheritAll(): Promise<unknown> {
    const { context, undertaker, remotes } = this
    const inherited = Promise.all(
      Array.from(remotes, async ([number, actor]) => {
        await undertaker.inherit({ number, gone: context.gone(actor) })
      }),
    )
    // `giveUp` waits for this only at its end, and hears of an error there.
    inherited.catch(nothing)
    return inherited
  }
  /** Deleted files are freed one after the other, each in a change. The Workers may still be there. */
  private async closeVolume(): Promise<void> {
    const { kernel, files, context, pair } = this
    if (!(kernel instanceof Kernel)) return this.closeInRust(pair!)
    await files.reapLater()
    for (let i = 0; i < DELETED; i++)
      await kernel.whenTaken(() => change(kernel, context), LAST_LOCK_MS)
  }
  private async closeInRust(pair: PairInRust): Promise<void> {
    const { kernel } = this
    await freeDeleted(kernel, LAST_LOCK_MS)
    for (let i = 0; i < DELETED; i++) await kernel.whenFree(() => pair.change(), LAST_LOCK_MS)
  }
}

export const subject: Subject<LivesPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], _plan, alone) {
    formatTables(memory!)
    installProgram(memory!, alone)
  },
  act(context) {
    const { me, plan, beMainThread } = context
    if (plan.disk && me === diskActor(plan)) return save(context)
    if (me !== PAGE) return work(context)
    beMainThread()
    return new Page(context).run()
  },
  watch: (watching) => new LivesWatch(watching),
  // To undo what one Worker has done, the page reads all tables of the kernel. Nobody else uses the other words here.
  isQuiet: (_memory, address) =>
    (address < AT.base || isBehindTables(address)) &&
    address !== FIRST &&
    address !== SECOND &&
    !isState(address) &&
    foundAt(address) === undefined,
  check(rules, { plan, memories: [memory], notes }, alone) {
    const kernel = { words: new Int32Array(memory!), at: AT }
    const w = storeWords(memory!)
    check(rules, notes, {
      plan,
      pair: [kernel.words[FIRST]!, kernel.words[SECOND]!],
      noted: w[Head.UNDO]!,
      names: w[Head.NAMES]!,
      losesHandles: alone !== undefined,
      kept: () => (alone ? openIn : keptIn)(memory!),
      audit: () =>
        auditKernel(kernel).concat(
          w[Head.LOCK] === 0 ? checkFiles({ memory: memory!, at: AT, w }) : [],
        ),
    })
  },
  nameOf: (_memory, address) => namePair(address) ?? nameOf(address),
  noteOf: (kind) => Seen[kind] ?? N[kind]!,
}
