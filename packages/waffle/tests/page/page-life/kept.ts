/**
 * For the suite `page-life`: a page is left in the middle of a save, the browser keeps it, and somebody goes back. Playwright can't ask a
 * page anything that comes back like this. So all pages here go their way by themselves, and note what they see where any page can read it.
 */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../runtime.ts"
import { describeLastDisk } from "../../kernel/page/api/last-disk.ts"
import { sh } from "../../kernel/page/api/life/in-page.ts"
import { inVolume, MARK, whenDiskHangs } from "../../kernel/page/api/life/tools.ts"
import { cutOffDisk, type WrittenAgain } from "./cut-off-disk.ts"
import { CUT_OFF_BYTES, IN_ROWS, Next, PAGE_BYTES, PAGES, type Plan } from "./kept-plan.ts"

const NOTES = "kept-page"
/** The page that somebody goes on to, and back from. */
const ELSEWHERE = "?after-kept-page"
const LEAVES = "leaves"
const STOPPED = "freeze"
const LOOK_MS = 20
/** Whoever writes one file after the other again needs a write for each page. */
const PAGE = `printf '%0${PAGE_BYTES - 1}d\\n' $i`
const WRITES = `echo ${MARK} >/work/mark; i=0; while [ $i -lt ${PAGES} ]; do i=$((i+1)); ${PAGE} >&3; ${PAGE} >&4; done 3>/work/one 4>/work/other`
/** Pages in a write, on average with those for the log. The program's pages lie in a row, but for a gap here and there. */
const ROW_PAGES = 16
/** The disk Worker closes the file within milliseconds, on a busy computer later. */
const CLOSE_MS = 5000

const notes = (): readonly string[] => JSON.parse(localStorage.getItem(NOTES) ?? "[]") as string[]
const note = (line: string): void =>
  localStorage.setItem(NOTES, JSON.stringify(notes().concat(line)))
const count = (what: string): number => notes().filter((line) => line.startsWith(what)).length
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
    const runtime = createRuntime(inVolume(plan.volume, { workers: { disk } }))
    await runtime.filesystem.ready()
    await sh(runtime, "echo first >/work/first; sync")
    const page = new Kept(runtime, plan, sh(runtime, WRITES), again.promise)
    // After the runtime's own listeners.
    document.addEventListener("freeze", () => note(`${STOPPED} ${cutOff()}`))
    globalThis.addEventListener("pageshow", (event) => {
      if (event instanceof PageTransitionEvent && event.persisted) void page.comeBack()
    })
    await page.leave()
  }
  /** While the disk hangs. */
  private async leave(): Promise<void> {
    await this.isDue
    this.isDue = whenDiskHangs()
    // The program may have ended, and everything of it may be saved. The last save must have something to write.
    await this.runtime.filesystem.writeFile("/work/left", "left")
    note(LEAVES)
    location.assign(ELSEWHERE)
  }
  private async comeBack(): Promise<void> {
    this.returns++
    note("back")
    try {
      await this.goOn()
    } catch (error) {
      note(String(error))
    }
  }
  private async goOn(): Promise<void> {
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
/** Only once the page before it is stopped, or the browser would not have to keep it. */
async function goBack(): Promise<void> {
  while (count(STOPPED) < count(LEAVES))
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
  history.back()
}
/**
 * Somebody went back, and the browser had to load the page anew. Every page of these suites comes by here. One that nobody went back to
 * doesn't ask for `localStorage` here: there are cases about when the runtime itself asks for it.
 */
function noteNewPage(): void {
  const [how] = performance.getEntriesByType("navigation") as (PerformanceNavigationTiming & {
    readonly notRestoredReasons?: unknown
  })[]
  if (how?.type !== "back_forward" || count(LEAVES) === 0) return
  note(`not kept: ${JSON.stringify(how.notRestoredReasons)}`)
}
const kept = {
  /** Answers at once. The page is left before anybody could hear more of it. */
  begin(plan: Plan): void {
    localStorage.removeItem(NOTES)
    void Kept.open(plan).catch((error: unknown) => note(String(error)))
  },
  notes,
}
export type KeptPage = typeof kept
Object.assign(globalThis, { kept })
if (location.search === ELSEWHERE) void goBack()
else noteNewPage()
