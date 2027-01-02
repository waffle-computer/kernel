/** For the suite `page-life`: a page is left in the middle of a save, the browser keeps it, and somebody goes back. See `kept-notes.ts`. */
import { createRuntime, startWith } from "../../../kernel/page/api/start.ts"
import { startSystem } from "../../../kernel/page/own/machine.ts"
import { coreIn } from "../../../kernel/page/system.ts"
import type { Runtime } from "../../../runtime.ts"
import { describeLastDisk } from "../../kernel/page/api/last-disk.ts"
import { sh } from "../../kernel/page/api/life/in-page.ts"
import { inVolume, MARK, whenDiskHangs } from "../../kernel/page/api/life/tools.ts"
import { cutOffDisk, type WrittenAgain } from "./cut-off-disk.ts"
import { forget, goElsewhere, note, notes, noteStop, whenBack } from "./kept-notes.ts"
import {
  CUT_OFF_BYTES,
  Elsewhere,
  IN_ROWS,
  Next,
  PAGE_BYTES,
  PAGES,
  type Plan,
} from "./kept-plan.ts"

/** Whoever writes one file after the other again needs a write for each page. */
const PAGE = `printf '%0${PAGE_BYTES - 1}d\\n' $i`
const WRITES = `echo ${MARK} >/work/mark; i=0; while [ $i -lt ${PAGES} ]; do i=$((i+1)); ${PAGE} >&3; ${PAGE} >&4; done 3>/work/one 4>/work/other`
/** Pages in a write, on average with those for the log. The program's pages lie in a row, but for a gap here and there. */
const ROW_PAGES = 16
/** The disk Worker closes the file within milliseconds, on a busy computer later. */
const CLOSE_MS = 5000

/**
 * With one Worker for programs. The page asks for the lock of each Worker that it starts, and Chromium doesn't keep a page that asks while it
 * is put away. On a busy computer another Worker may start just then. `kept-start.ts` has a page with a Worker that starts.
 */
const startWithOneWorker = startWith(async () => ({
  startMachine: (_, onError, life, supplies) => {
    const { sources } = life.plan
    return startSystem({ sources, core: coreIn(sources), workers: 1 }, onError, life, supplies)
  },
}))

/** That the save was cut off, or how the volume stands. The browser stops the page only after this. */
function cutOff(): string {
  const end = performance.now() + CLOSE_MS
  for (;;) {
    const disk = describeLastDisk()[0] ?? ""
    if (disk.includes("file CLOSED") && disk.includes("COMMITTING 1"))
      return "in the middle of a save"
    if (performance.now() > end) return disk
  }
}
const inWords = ({ writes, bytes }: WrittenAgain): string =>
  bytes >= CUT_OFF_BYTES && bytes / writes >= ROW_PAGES * PAGE_BYTES
    ? IN_ROWS
    : `written again: ${bytes} bytes in ${writes} writes`

class Kept {
  private returns = 0
  /** The next save that is cut off. Listened for before the page is left: a disk that goes on can be quicker than the page. */
  private isDue = whenDiskHangs()
  private constructor(
    private readonly runtime: Runtime,
    private readonly plan: Plan,
    private readonly program: Promise<string>,
    private readonly again: Promise<WrittenAgain>,
  ) {}
  static async open(plan: Plan): Promise<void> {
    const times = plan.next === Next.IsLeftAgain ? 2 : 1
    const again = Promise.withResolvers<WrittenAgain>()
    const disk = (): Worker => cutOffDisk({ times, laterMs: plan.restMs }, again.resolve)
    const runtime = createRuntime(inVolume(plan.volume, { workers: { disk } }), startWithOneWorker)
    await runtime.filesystem.ready()
    await sh(runtime, "echo first >/work/first; sync")
    const page = new Kept(runtime, plan, sh(runtime, WRITES), again.promise)
    noteStop(cutOff)
    whenBack(() => page.goOn())
    await page.leave()
  }
  /** While the disk hangs. */
  private async leave(): Promise<void> {
    await this.isDue
    this.isDue = whenDiskHangs()
    // The program may have ended, and everything of it may be saved. The last save must have something to write.
    await this.runtime.filesystem.writeFile("/work/left", "left")
    goElsewhere(Elsewhere.GoesBack)
  }
  private async goOn(): Promise<void> {
    this.returns++
    const { next } = this.plan
    if (next === Next.IsLeftAgain && this.returns === 1) return this.leave()
    if (next === Next.Ends) {
      // Nobody waits for the program that is ended with it.
      this.program.catch(() => undefined)
      await this.runtime.dispose()
      note(inWords(await this.again))
      return note("over")
    }
    const said = await this.program
    if (said !== "") note(`the program says ${said}`)
    await this.save()
    note(inWords(await this.again))
    const heard = await sh(this.runtime, "echo later >/work/later")
    if (heard !== "") note(`the later change says ${heard}`)
    await this.save()
    note("over")
  }
  /** Through the page, which hears of a failure. The command `sync` says 0 then too, because `sync()` has no result in C. */
  private async save(): Promise<void> {
    await this.runtime.filesystem.sync()
    note("saved")
  }
}
const kept = {
  /** Answers at once. The page is left before anybody could hear more of it. */
  begin(plan: Plan): void {
    forget()
    void Kept.open(plan).catch((error: unknown) => note(String(error)))
  },
  notes,
}
export type KeptPage = typeof kept
Object.assign(globalThis, { kept })
