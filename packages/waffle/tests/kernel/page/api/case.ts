/**
 * A case for the page's calls, as a product would write it. It runs in a real browser, with a runtime of its own on the real
 * programs. The suite `page-calls` finds it through `browser.ts`.
 */
import { countsOf } from "../../audit/counts.ts"
import { startMachine } from "../../../../kernel/page/own/machine.ts"
import type { Machine, StartMachine } from "../../../../kernel/page/api/page.ts"
import { createRuntime, startWith } from "../../../../kernel/page/api/start.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"

export const DASH = "/usr/bin/dash"
export const ENV = { PATH: "/usr/bin:/bin" }
const SETTLE_LOOKS = 200
const LOOK_MS = 10
const decoder = new TextDecoder()

/** Why a case is known to fail. The suite fails as soon as it is right. */
export interface Fails {
  readonly fails?: string
  /** Only with the core in TypeScript: a fault that is repaired in Rust alone. */
  readonly failsInTypeScript?: string
}
type Counts = ReturnType<typeof countsOf>
/** With a line for each process and Worker, because what stays behind may do so only once in a thousand times. */
type Left = Counts & { readonly tables: readonly string[] }
export interface PageCase extends Fails {
  readonly name: string
  /** It is right when both are equal. */
  readonly right: unknown
  /** It fills a GiB of memory, see `isLarge` in `tests/programs/case.ts`. */
  readonly isLarge?: boolean
  /** Outer guard for a case that limits its steps separately. */
  readonly limitMs?: number
  got(place: Place): Promise<unknown>
}
/** One runtime, and what it holds. */
export class Place {
  /** Without a page there is another one. */
  static start: StartMachine = startWith(async () => ({ startMachine }))
  private machine: Machine | undefined
  readonly runtime: Runtime
  constructor(options: RuntimeOptions = {}, start = Place.start) {
    this.runtime = createRuntime(options, async (...given) => {
      this.machine = await start(...given)
      return this.machine
    })
  }
  /** Its output as text and how it ended. */
  async sh(script: string, options = {}): Promise<{ out: string; err: string; exit: unknown }> {
    const { exit, stdout, stderr } = await this.runtime.run(DASH, ["-c", script], {
      env: ENV,
      ...options,
    })
    return { out: textOf(stdout.bytes), err: textOf(stderr.bytes), exit }
  }
  /** What a program can do with files and the page's calls can't. There has to be a system already. */
  async inFiles(work: (files: Machine["files"]) => number): Promise<void> {
    const { files } = this
    const errno = await files.patient(() => {
      files.actFor(0, 0)
      return work(files)
    })
    if (errno < 0) throw new Error(`errno ${-errno}`)
  }
  /** Processes, open files, pipes and blocks in use. */
  counts(): Counts {
    return countsOf(this.machine!.kernel)
  }
  /** One line per process and Worker. */
  describe(): readonly string[] {
    return this.machine?.kernel.describe() ?? ["it has not started"]
  }
  /** Whether the core in Rust answers its programs, once the runtime has started. */
  get isInRust(): boolean {
    return this.machine!.core !== undefined
  }
  /** Without the page's own calls, once the runtime has started. */
  get files(): Machine["files"] {
    return this.machine!.files
  }
  /** What is still there of what `work` has used, after a moment. Nothing is right. */
  async left(work: () => Promise<unknown>): Promise<Partial<Left>> {
    // The first command makes some things that stay, and so do the page's first look at a file and the first one it opens.
    await this.sh("true")
    await this.runtime.filesystem.stat("/")
    await this.runtime.filesystem.readText("/none")
    const before = await this.steady()
    await work()
    for (let i = 0; i < SETTLE_LOOKS && isMore(this.counts(), before); i++) await sleep(LOOK_MS)
    const after = this.counts()
    return isMore(after, before) ? { ...after, tables: this.describe() } : {}
  }
  private async steady(): Promise<Counts> {
    let last = this.counts()
    for (let same = 0; same < 3;) {
      await sleep(LOOK_MS)
      const now = this.counts()
      same = isMore(now, last) || isMore(last, now) ? 0 : same + 1
      last = now
    }
    return last
  }
}
const isMore = (now: Counts, before: Counts): boolean =>
  (Object.keys(now) as (keyof Counts)[]).some((what) => now[what] > before[what])

export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))
/** Whether something comes within this time. No timer is left behind. */
export function comes(what: Promise<unknown>, withinMs: number): Promise<boolean> {
  const answer = Promise.withResolvers<boolean>()
  const timer = setTimeout(answer.resolve, withinMs, false)
  void what.then(() => answer.resolve(true))
  return answer.promise.finally(() => clearTimeout(timer))
}
