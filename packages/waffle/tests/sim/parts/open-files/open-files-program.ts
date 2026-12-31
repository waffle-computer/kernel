/** A program that changes files, and the page, which has some of them open and looks at them once that one is gone. */
import { BrokenWord } from "../../../../kernel/core/shared-numbers.ts"
import { type LaterOrder, Making, partsOf } from "../../../../kernel/core/making.ts"
import { makePart } from "../../../../kernel/core/making-in-rust.ts"
import type { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { SOURCE_WORDS } from "../../../../kernel/tables/files.ts"
import { G } from "../../../../kernel/tables/layout.ts"
import type { UnderLock } from "../../../../kernel/tables/lock.ts"
import { InodeField as I } from "../../../../kernel/tables/store.ts"
import { NO_PROGRAM } from "../../../../kernel/worker/task/unfinished.ts"
import { Seen } from "../../lock/watch.ts"
import { type Context, needed, type Subject, type WasmAlone } from "../../threads.ts"
import { SceneInRust } from "../../rust/scene.ts"
import { Called, CallWatch } from "../calls.ts"
import { fileSceneOf } from "../file-scene.ts"
import { hostOf } from "../host.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf } from "../scene.ts"
import { formatTables, kernelFor, PAGES_WORKER, pageFor, TABLES_BYTES } from "../tables.ts"
import { FileCalls } from "./calls.ts"
import {
  Does,
  KEPT_ONE,
  LATE,
  N,
  OPEN_FILES,
  type OpenFilesPlan,
  PAGE,
  PATHS,
  SHELL_SLOT,
  SLOT,
  VICTIM,
} from "./plan.ts"
import { check } from "./rules.ts"
import { inodeWord } from "./rows.ts"

type Run = Context<OpenFilesPlan>
/** Longer than the program takes. */
const LONG_MS = 1000
const BYTES = Uint8Array.of(1, 2, 3)
/** Stands for the contents of the file that comes later. */
const SOURCE = Int32Array.from({ length: SOURCE_WORDS }, (_, i) => i + 1)
const CONTENTS = new Uint8Array(5000).fill(7)
/** Checked when it is made, because the page names a file by its row. */
const LATE_ROW = 4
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
  const { plan, note, wasm, atRisk, post } = context
  kernel.mutex.chaos = atRisk
  const calls = new FileCalls(kernel, SLOT, needed(wasm).memory)
  for (const [number, step] of plan.steps.entries()) {
    note(N.DOES, number)
    if (step.does === Does.TELL) post(PAGE, true)
    else calls.make(step)
    note(N.DONE, number)
  }
  note(N.ENDS)
  hostOf(kernel).end(SLOT, 0)
  note(N.GONE)
}
function run(context: Run): void {
  const { note, wasEnded } = context
  const kernel = kernelFor(context)
  try {
    work(context, kernel)
  } catch (error) {
    if (!wasEnded(error)) return tellBroken(context, kernel, error)
    // Its code goes on for a moment, as after a full stack. It puts its change back, and can end in the middle of that.
    kernel.changes.abandon()
    note(N.TIDIED)
  }
}

class Page {
  /** The descriptor of the file that waits for its contents, and one, or 0. */
  private held = 0
  constructor(
    private readonly context: Run,
    private readonly kernel: PageOwner,
  ) {}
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
    note(N.KEEPS, this.kernel.words[inodeWord(LATE_ROW, I.NLINK)]!, LATE_ROW)
  }
  async keepAgain(isTold: Promise<void>): Promise<void> {
    const { note, gone } = this.context
    await Promise.race([isTold, gone(VICTIM)])
    note(N.CLOSES)
    await this.drop()
    note(N.CLOSED)
    await this.keep()
  }
  private async drop(): Promise<void> {
    const { held, kernel } = this
    this.held = 0
    if (held > 0) await this.now(() => kernel.close(SHELL_SLOT, held - 1))
  }
  async bury(): Promise<void> {
    const { note, gone, isGone, terminate } = this.context
    const proof = gone(VICTIM)
    await Promise.race([proof, new Promise((resolve) => void setTimeout(resolve, LONG_MS))])
    if (!isGone(VICTIM)) terminate(VICTIM)
    const { undone } = await new Undertaker(this.kernel).find({ number: VICTIM, gone: proof })
    note(N.BURIED, undone)
  }
  /** At all that it has open, and at all paths. */
  async look(): Promise<void> {
    const { kernel, files, held } = this
    const { note } = this.context
    for (const fd of OPEN_FILES.keys()) {
      this.sees(await this.now(() => kernel.page.lookAtOpen(SHELL_SLOT, fd)))
      note(N.SAW_OPEN, fd)
    }
    if (held > 0) {
      this.sees(await this.now(() => kernel.page.lookAtOpen(SHELL_SLOT, held - 1)))
      note(N.SAW_OPEN, KEPT_ONE)
    }
    for (const [number, path] of PATHS.entries()) {
      const facts = await this.now(() => files.look(path))
      this.sees(facts)
      note(N.SAW_PATH, number, Number(typeof facts === "object" && facts.stat !== undefined))
    }
  }
  private sees(facts: unknown): void {
    if (typeof facts !== "object") throw new Error(`a look at a file answers ${facts}`)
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
async function look(context: Run): Promise<void> {
  const { plan, beMainThread, receive } = context
  beMainThread()
  const kernel = pageFor(context)
  const page = new Page(context, kernel)
  const isTold = new Promise<void>((resolve) => receive(() => resolve()))
  const keep = async (): Promise<void> => {
    if (plan.keeps > 0) await page.keep()
    if (plan.keeps > 1) await page.keepAgain(isTold)
  }
  try {
    // The program may have ended with the lock, so the page can't wait for this before it has looked after that.
    const keeping = keep()
    await page.bury()
    await keeping
    await page.look()
    await page.bring()
    await page.look()
    if (plan.closes) await page.close()
  } catch (error) {
    tellBroken(context, kernel, error)
  }
}

export const subject: Subject<OpenFilesPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], _plan, alone) {
    formatTables(memory!)
    const scene = fileSceneOf(PAGES_WORKER, alone)
    const shell = scene.host()
    for (const path of OPEN_FILES) scene.write(shell, scene.open(shell, path), BYTES)
    new LateScene(needed(alone)).make()
    setWorkerOf(memory!, scene.fork(shell), VICTIM)
  },
  act: (context) => (context.me === PAGE ? look(context) : run(context)),
  watch: (watching) => new CallWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) => check(rules, notes, plan, memory!),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Called[kind] ?? Seen[kind]!,
}
