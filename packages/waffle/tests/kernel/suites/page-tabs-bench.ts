/** Real tabs of a browser that share a workspace, for the suite `page-tabs`. */
import type { Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import type { Seen, SharedTab } from "../page/api/tabs/in-page.ts"
import { processesOf } from "../runner/folder.ts"
import { Engine } from "../runner/names.ts"
import { CLEAR, type TestPage } from "../runner/page.ts"
import type { TestRun } from "../runner/test-run.ts"

export const STATE_MS = 30_000
/** For so long a page stands still that another tab can't wake. Longer than that one waits before it says that nobody answers. */
export const STILL_MS = 8000
/** A tab that should do nothing gets so long to do something. */
export const NOTHING_MS = 500
/** In Chromium before this one, a clear while two tabs have files open often breaks the site's storage until the browser is started again. */
const REPAIRED_CHROMIUM = 161
export const isOldChromium = ({ plan, version }: TestRun): boolean =>
  plan.engine === Engine.Chromium && Number.parseInt(version, 10) < REPAIRED_CHROMIUM
const RESTART = "STORAGE_RESTART_REQUIRED"
const NETWORK_PROCESS = /NetworkProcess/

type Op = keyof SharedTab
type Asked = readonly [op: Op, args: readonly unknown[]]
const inPage = ([op, args]: Asked): unknown =>
  (globalThis as unknown as { shared: Record<string, (...args: unknown[]) => unknown> }).shared[
    op
  ]!(...args)

export class Tab {
  constructor(
    readonly name: string,
    readonly page: Page,
    private readonly site: TestPage,
  ) {}
  call<O extends Op>(
    op: O,
    ...args: Parameters<SharedTab[O]>
  ): Promise<Awaited<ReturnType<SharedTab[O]>>> {
    return this.page.evaluate(inPage, [op, args] as Asked) as never
  }
  seen = (): Promise<Seen> => this.call("seen")
  async until(...wanted: readonly string[]): Promise<Seen> {
    let seen: Seen | undefined
    const isThere = async (): Promise<boolean> => wanted.includes((seen = await this.seen()).now)
    await untilObserved(isThere, `${this.name}: ${wanted.join(" or ")}`, STATE_MS).catch(
      (error: unknown) => {
        throw new Error(`${String(error)}, but ${JSON.stringify(seen)}`)
      },
    )
    return seen!
  }
  sh = (script: string): Promise<string> => this.call("sh", script)
  async reload(): Promise<void> {
    await this.page.reload()
    await this.site.whenReady(this.page)
  }
  close = (): Promise<void> => this.page.close()
}
export class Bench {
  constructor(
    readonly run: TestRun,
    readonly site: TestPage,
    readonly volume: string,
  ) {}
  /** One that has not joined. */
  async bare(name: string): Promise<Tab> {
    const page = await this.site.context.newPage()
    await navigateTestPage(page, this.site.url)
    await this.site.whenReady(page)
    return new Tab(name, page, this.site)
  }
  async open(name: string, isPhone = false): Promise<Tab> {
    const tab = await this.bare(name)
    await tab.call("join", this.volume, isPhone)
    return tab
  }
  async leader(name: string, isPhone = false): Promise<Tab> {
    const tab = await this.open(name, isPhone)
    await tab.until("leader")
    return tab
  }
  async clear(): Promise<void> {
    const page = await this.site.context.newPage()
    await navigateTestPage(page, this.site.url + CLEAR)
    await page.close()
  }
  /** The older Chromium can break the site's storage in a clear while somebody has files open. Another clear repairs that. */
  async leaderAfterClear(name: string): Promise<Tab> {
    const tab = await this.open(name)
    const { error } = await tab.call("settled")
    if (error !== RESTART || !isOldChromium(this.run)) return tab
    this.run.note(`${this.run.version} lost the site's storage in a clear`)
    await tab.close()
    await this.clear()
    return this.leader(name)
  }
  async networkProcesses(): Promise<number[]> {
    const pids = await processesOf(this.site.profile)
    const command = ["ps", "-ww", "-o", "pid=,args=", "-p", pids.join(",")]
    const lines = (await new Response(Bun.spawn(command).stdout).text()).split("\n")
    return lines
      .filter((line) => NETWORK_PROCESS.test(line))
      .map((line) => Number.parseInt(line, 10))
  }
  async closeAll(): Promise<void> {
    // The first page stays: WebKit ends with its last one.
    const others = this.site.context.pages().filter((page) => page !== this.site.page)
    for (const page of others) await page.close().catch(() => undefined)
  }
}
export const unlike = (got: unknown, right: unknown): string | undefined =>
  JSON.stringify(got) === JSON.stringify(right)
    ? undefined
    : `got ${JSON.stringify(got)}, not ${JSON.stringify(right)}`

export interface TabsCase {
  readonly name: string
  readonly work: (bench: Bench) => Promise<string | undefined>
  /** It needs something that only this one has. */
  readonly only?: Engine
  /** Firefox may run all tabs of a site in one thread, so when one stands still the others do too. */
  readonly needsThreads?: boolean
  readonly clearsShared?: boolean
  /** It makes a page crash. */
  readonly crashes?: boolean
  /** The browser stops its tabs. */
  readonly isPlain?: boolean
}
