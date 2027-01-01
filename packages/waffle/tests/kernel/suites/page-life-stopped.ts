/**
 * Chromium stops a page, and its Workers wherever they are, when it keeps a page for a person who goes back, and also when a tab is only in
 * the background. The browser's own tools do the same for a test. The page stays hidden afterwards, and hears no `pageshow`.
 */
import type { CDPSession, Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import type { Stopped } from "../../page/page-life/stopped.ts"
import type { LifeOfPage } from "../page/api/life/in-page.ts"
import { Engine } from "../runner/names.ts"
import type { TestPage } from "../runner/page.ts"

interface InPage {
  readonly life: LifeOfPage
  readonly stopped: Stopped
}
export interface Bench {
  readonly tab: TestPage
}
const VOLUME = "life"
/** Longer than the slow disk needs for its write. Its Worker stands before the next one then. */
const LONG_MS = 1000

/** These run in the page. */
const hangInSave = (): Promise<void> => (globalThis as unknown as InPage).stopped.hangInSave()
const saveSlowly = (): Promise<void> => (globalThis as unknown as InPage).stopped.saveSlowly()
const heard = (): ReturnType<Stopped["heard"]> => (globalThis as unknown as InPage).stopped.heard()
const whenSaved = (): Promise<string | undefined> =>
  (globalThis as unknown as InPage).stopped.whenSaved()
const text = (): string => (globalThis as unknown as InPage).stopped.text()
const found = async (name: string): Promise<string | undefined> => {
  const { life } = globalThis as unknown as InPage
  const failure = await life.begin({ filesystem: { storage: "opfs", name } })
  return failure ?? life.sh("cat /work/file")
}

/** A page of its own in front of the first one, because it stays hidden. */
export async function inOwnPage<T>(
  { tab }: Bench,
  work: (page: Page, tools: CDPSession) => Promise<T>,
): Promise<T> {
  const page = await tab.context.newPage()
  try {
    await navigateTestPage(page, tab.url)
    await tab.whenReady(page)
    return await work(page, await tab.context.newCDPSession(page))
  } finally {
    await page.close()
  }
}
export async function stopFor(tools: CDPSession, ms: number): Promise<void> {
  await tools.send("Page.setWebLifecycleState", { state: "frozen" })
  await Bun.sleep(ms)
  await tools.send("Page.setWebLifecycleState", { state: "active" })
}
const stopWhileSaving = (bench: Bench): Promise<string | undefined> =>
  inOwnPage(bench, async (page, tools) => {
    await page.evaluate(hangInSave)
    await stopFor(tools, 0)
    const [stop, goOn] = await page.evaluate(heard)
    const isRight =
      stop?.disk?.includes("file OPEN") &&
      stop.disk.includes("PAGE_STOPPED 1") &&
      goOn?.disk?.includes("PAGE_STOPPED 0")
    return isRight ? undefined : JSON.stringify([stop, goOn])
  })
const stopInBackground =
  (ms: number) =>
  async (bench: Bench): Promise<string | undefined> => {
    const { events, failure, wanted } = await inOwnPage(bench, async (page, tools) => {
      await page.evaluate(saveSlowly)
      await stopFor(tools, ms)
      return {
        failure: await page.evaluate(whenSaved),
        events: (await page.evaluate(heard)).map(({ event }) => event).join(", "),
        wanted: await page.evaluate(text),
      }
    })
    if (failure !== undefined || events !== "freeze, resume")
      return JSON.stringify({ failure, events })
    const got = await bench.tab.evaluate(found, VOLUME)
    return got === wanted ? undefined : `the next page finds ${JSON.stringify(got)}`
  }

export const STOPPED_CASES = [
  {
    name: "a page that the browser stops during a save tells its disk Worker to write nothing more",
    work: stopWhileSaving,
  },
  {
    name: "a tab that the browser stops in the background during a save finishes it once it goes on",
    work: stopInBackground(LONG_MS),
  },
  {
    name: "a tab that the browser stops during a save and lets go on at once finishes it too",
    work: stopInBackground(0),
  },
].map((one) => ({ ...one, onlyIn: Engine.Chromium, isPlain: true }))
