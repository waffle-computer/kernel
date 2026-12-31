/** Programs that change files, and the page, which has some of them open and looks at them once the programs are gone. */
import { BrokenWord } from "../../../../kernel/core/shared-numbers.ts"
import { type LaterOrder, Making, partsOf } from "../../../../kernel/core/making.ts"
import { makePart } from "../../../../kernel/core/making-in-rust.ts"
import type { Facts } from "../../../../kernel/core/facts-in-rust.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { SOURCE_WORDS } from "../../../../kernel/tables/files.ts"
import { G } from "../../../../kernel/tables/layout.ts"
import { Condemned } from "../../../../kernel/tables/process.ts"
import type { UnderLock } from "../../../../kernel/tables/lock.ts"
import { Head, InodeField as I } from "../../../../kernel/tables/store.ts"
import { NO_PROGRAM } from "../../../../kernel/worker/task/unfinished.ts"
import { rest } from "../../lock/rest.ts"
import { Seen } from "../../lock/watch.ts"
import { type Context, needed, type Subject, type WasmAlone } from "../../threads.ts"
import { SceneInRust } from "../../rust/scene.ts"
import { Called, CallWatch } from "../calls.ts"
import { fileSceneOf } from "../file-scene.ts"
import { hostOf } from "../host.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf } from "../scene.ts"
import { AT, formatTables, kernelFor, PAGES_WORKER, pageFor, TABLES_BYTES } from "../tables.ts"
import { FileCalls } from "./calls.ts"
import {
  Does,
  type Kill,
  KEPT_ONE,
  LATE,
  LATE_ROW,
  N,
  OPEN_FILES,
  type OpenFilesPlan,
  pageOf,
  PATHS,
  SHELL_SLOT,
  slotOf,
  VICTIM,
} from "./plan.ts"
import { check } from "./rules.ts"

type Run = Context<OpenFilesPlan>
/** Longer than the others take for what they do. */
const REST_MS = 20
/** What a program tells the page. */
enum Tells {
  /** It has come to its step `TELL`. */
  FAR = 1,
  /** Its process has ended. */
  OVER = 2,
  /** It has found that the tables contradict each other. */
  BROKEN = 3,
}
const BYTES = Uint8Array.of(1, 2, 3)
/** Stands for the contents of the file that comes later. */
const SOURCE = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i + 1)
const CONTENTS = new Uint8Array(5000).fill(7)
const NAMES_LEFT = AT.base + AT.inode + LATE_ROW * I.WORDS + I.NLINK
const later: LaterOrder = {
  kind: Making.LATER,
  path: LATE,
  mode: 0o755,
  size: CONTENTS.length,
  source: SOURCE,
}

class LateScene extends SceneInRust {
  constructor(alone: WasmAlone) {
    super(PAGES_WORKER, alone)
  }
  make(): void {
    this.works(makePart(this.core, partsOf([later])[0]!).answer)
    // It answers 0 when that row has something else.
    const kept = this.works(this.core.keepWaiting(SHELL_SLOT, LATE_ROW, SOURCE))
    this.close(SHELL_SLOT, kept - 1)
  }
}

/** Says which row is broken when somebody has found one, and otherwise throws the error on. */
function tellBroken({ note }: Run, { words }: PageOwner | WorkerInRust, error: unknown): void {
  const said = Atomics.load(words, G.Broken)
  if (said === BrokenWord.NONE) throw error
  note(N.BROKEN, said & BrokenWord.PLACE_MASK, said >>> BrokenWord.PLACE_BITS)
}

function work(context: Run, kernel: WorkerInRust): void {
  const { me, plan, note, wasm, atRisk, post } = context
  const slot = slotOf(me)
  kernel.mutex.chaos = atRisk
  const calls = new FileCalls(kernel, slot, needed(wasm).memory)
  for (const [number, step] of plan.programs[me]!.entries()) {
    note(N.DOES, number)
    if (step.does === Does.TELL) post(pageOf(plan), Tells.FAR)
    else if (step.does === Does.REST) rest(REST_MS)
    else calls.make(step)
    note(N.DONE, number)
  }
  note(N.ENDS)
  hostOf(kernel).end(slot, 0)
  note(N.GONE)
  post(pageOf(plan), Tells.OVER)
}
/** It leaves in the same way when it was told to stop and when the system is over because its tables are broken. */
function leave(context: Run, kernel: WorkerInRust, error: unknown): void {
  const { note, post, plan } = context
  const isWhole = Atomics.load(kernel.words, G.Broken) === BrokenWord.NONE
  if (isWhole && error instanceof Condemned) return note(N.STOPPED)
  tellBroken(context, kernel, error)
  post(pageOf(plan), Tells.BROKEN)
}
function run(context: Run): void {
  const { note, wasEnded } = context
  const kernel = kernelFor(context)
  try {
    work(context, kernel)
  } catch (error) {
    if (!wasEnded(error)) return leave(context, kernel, error)
    // Its code goes on for a moment, as after a full stack. It puts its change back, and can end in the middle of that.
    kernel.changes.abandon()
    note(N.TIDIED)
  }
}

class Page {
  /** The descriptor of the file that waits for its contents, and one, or 0. */
  private held = 0
  private readonly undertaker: Undertaker
  private readonly isFar: Promise<void>
  readonly isBroken: Promise<void>
  /** By the program. Of one that is ended nobody hears this. */
  private readonly over: readonly Promise<void>[]
  constructor(
    private readonly context: Run,
    private readonly kernel: PageOwner,
  ) {
    this.undertaker = new Undertaker(kernel)
    const far = Promise.withResolvers<void>()
    const broken = Promise.withResolvers<void>()
    const over = context.plan.programs.map(() => Promise.withResolvers<void>())
    context.receive((from, what) => {
      if (what === Tells.FAR) return far.resolve()
      if (what === Tells.BROKEN) return broken.resolve()
      over[from]!.resolve()
    })
    this.isFar = far.promise
    this.isBroken = broken.promise
    this.over = over.map(({ promise }) => promise)
  }
  /** The page may not wait for the lock, so it comes again. */
  private now<T>(work: UnderLock<T>): Promise<T> {
    return this.kernel.whenFree(work)
  }
  private get files(): PageOwner["page"]["files"] {
    return this.kernel.page.files
  }
  async keep(): Promise<void> {
    const { note } = this.context
    this.held = (await this.now(() => this.kernel.page.keep(SHELL_SLOT, LATE_ROW, SOURCE))) ?? 0
    if (this.held <= 0) return note(N.KEEPS_NOTHING, this.held)
    note(N.KEEPS, this.kernel.words[NAMES_LEFT]!, LATE_ROW)
  }
  async keepAgain(): Promise<void> {
    const { note, gone, plan } = this.context
    const ends = Array.from(plan.programs.keys(), gone)
    await Promise.race(
      [this.isFar].concat(
        ends,
        Promise.all(this.over).then(() => {}),
      ),
    )
    note(N.CLOSES)
    await this.drop()
    note(N.CLOSED, Atomics.load(this.kernel.words, AT.base + Head.DYING))
    await this.keep()
  }
  private async drop(): Promise<void> {
    const { held, kernel } = this
    this.held = 0
    if (held > 0) await this.now(() => kernel.close(SHELL_SLOT, held - 1))
  }
  /** Each as soon as it is gone. One that ends by itself leaves nothing. */
  async bury(): Promise<void> {
    const { programs } = this.context.plan
    await Promise.all(Array.from(programs.keys(), (program) => this.buryOne(program)))
  }
  private async buryOne(program: number): Promise<void> {
    const { note, gone, isGone, terminate, plan } = this.context
    const proof = gone(program)
    if (plan.kill && program === VICTIM) return this.kill(plan.kill, proof)
    await Promise.race([proof, this.over[program]!])
    if (!plan.ends) return
    if (!isGone(program)) terminate(program)
    const { undone } = await this.undertaker.find({ number: program, gone: proof })
    note(N.BURIED, undone, program)
  }
  private async kill({ marks, goesOn }: Kill, proof: Promise<void>): Promise<void> {
    const { note, terminate } = this.context
    const target = { number: VICTIM, gone: proof }
    const end = (): void => terminate(VICTIM, goesOn)
    if (!marks) end()
    // Nothing else of it is used.
    const worker = { terminate: end } as unknown as Worker
    const burial = marks
      ? this.undertaker.condemn({ worker, ...target })
      : this.undertaker.find(target)
    const { undone } = await burial
    note(N.BURIED, undone, VICTIM)
  }
  /** At all that it has open, and at all paths. */
  async look(): Promise<void> {
    const { kernel, files, held } = this
    const { note } = this.context
    for (const fd of OPEN_FILES.keys()) {
      const facts = this.sees(await this.now(() => kernel.page.lookAtOpen(SHELL_SLOT, fd)))
      note(N.SAW_OPEN, fd, facts.stat?.ino)
    }
    if (held > 0) {
      const facts = this.sees(await this.now(() => kernel.page.lookAtOpen(SHELL_SLOT, held - 1)))
      note(N.SAW_OPEN, KEPT_ONE, facts.stat?.ino)
    }
    for (const [number, path] of PATHS.entries()) {
      const { stat } = this.sees(await this.now(() => files.look(path)))
      note(N.SAW_PATH, number, Number(stat !== undefined))
    }
  }
  private sees(facts: Facts | number | undefined): Facts {
    if (typeof facts !== "object")
      throw new Error(`a look at a file answers ${JSON.stringify(facts)}`)
    return facts
  }
  async bring(): Promise<void> {
    const { files, held } = this
    if (held <= 0) return
    const file = files.rows.identityOf(LATE_ROW)
    const filling = { row: LATE_ROW, file, program: NO_PROGRAM, first: 0 }
    const contents = { source: SOURCE, bytes: CONTENTS }
    do filling.first = (await this.now(() => files.fill(filling, contents))) ?? 0
    while (filling.first > 0)
    if (filling.first < 0) throw new Error(`the late file is not filled: ${filling.first}`)
  }
  async close(): Promise<void> {
    const { kernel, files } = this
    await this.drop()
    for (const fd of OPEN_FILES.keys()) await this.now(() => kernel.close(SHELL_SLOT, fd))
    while (await this.now(() => files.reapStep())) {}
  }
}
async function useFiles(page: Page, plan: OpenFilesPlan): Promise<void> {
  const keep = async (): Promise<void> => {
    if (plan.keeps > 0) await page.keep()
    if (plan.keeps > 1) await page.keepAgain()
  }
  // The program may have ended with the lock, so the page can't keep a file before it has looked after that.
  await Promise.all([keep(), page.bury()])
  await page.look()
  await page.bring()
  await page.look()
  if (plan.closes) await page.close()
}
async function look(context: Run): Promise<void> {
  const { plan, beMainThread, terminate } = context
  beMainThread()
  const kernel = pageFor(context)
  const page = new Page(context, kernel)
  const files = useFiles(page, plan).then(() => true)
  const isBroken = page.isBroken.then(() => false)
  try {
    if (await Promise.race([files, isBroken])) return
  } catch (error) {
    tellBroken(context, kernel, error)
  }
  // As in the system: whoever has found it can still have the lock, so nobody else goes on, and the page ends all Workers.
  for (const program of plan.programs.keys()) terminate(program)
}

export const subject: Subject<OpenFilesPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { programs }, alone) {
    formatTables(memory!)
    const scene = fileSceneOf(PAGES_WORKER, alone)
    const shell = scene.host()
    for (const path of OPEN_FILES) scene.write(shell, scene.open(shell, path), BYTES)
    new LateScene(needed(alone)).make()
    for (const program of programs.keys()) setWorkerOf(memory!, scene.fork(shell), program)
  },
  act: (context) => (context.me === pageOf(context.plan) ? look(context) : run(context)),
  watch: (watching) => new CallWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) => check(rules, notes, plan, memory!),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Called[kind] ?? Seen[kind]!,
}
