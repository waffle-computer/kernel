/**
 * A page is left, or stopped, while one of its Workers is only just starting. Chromium keeps a page that is left, and the runtime must not
 * be what ends it there. Once the browser ends it, nothing of it may be left.
 */
import { untilObserved } from "../../../testing/page-wait.ts"
import { Elsewhere, Starting, type StartPlan } from "../../page/page-life/kept-plan.ts"
import type { KeptPage } from "../../page/page-life/kept.ts"
import type { KeptStart } from "../../page/page-life/kept-start.ts"
import type { LifeOfPage } from "../page/api/life/in-page.ts"
import { Engine } from "../runner/names.ts"
import { type Bench, inOwnPage, stopFor } from "./page-life-stopped.ts"

interface InPage {
  readonly life: LifeOfPage
  readonly kept: KeptPage
  readonly keptStart: KeptStart
}
/** For what hangs. All of it takes a few seconds. */
const LIMIT_MS = 60_000
const LEFT = ["leaves", "freeze while a Worker starts"]
const SAVED = "saved"
const WENT_ON = LEFT.concat("back", SAVED)
const WORKERS: Readonly<Record<Starting, string>> = {
  [Starting.Program]: "the Worker of its program",
  [Starting.Disk]: "its disk Worker",
}

/** These run in the page. */
const begin = (plan: StartPlan): void => (globalThis as unknown as InPage).keptStart.begin(plan)
const stand = (plan: StartPlan): Promise<void> =>
  (globalThis as unknown as InPage).keptStart.stand(plan)
const whenSaved = (): Promise<string> => (globalThis as unknown as InPage).keptStart.whenSaved()
const drop = (plan: Pick<StartPlan, "starting">): Promise<string | undefined> =>
  (globalThis as unknown as InPage).keptStart.drop(plan)
const notes = (): readonly string[] => (globalThis as unknown as InPage).kept.notes()
const found = async ([name, script]: readonly [string, string]): Promise<string> => {
  const { life } = globalThis as unknown as InPage
  const failure = await life.begin({ filesystem: { storage: "opfs", name } })
  return failure ?? life.sh(script)
}

/** Waits for as many notes, or for the end of the wait, and answers what is wrong with them. */
async function isNoted({ tab }: Bench, expected: readonly string[]): Promise<string | undefined> {
  const heard = (): Promise<readonly string[]> => tab.evaluate(notes, undefined)
  const isOver = async (): Promise<boolean> => (await heard()).length >= expected.length
  await untilObserved(isOver, "the end", LIMIT_MS).catch(() => undefined)
  const got = JSON.stringify(await heard())
  return got === JSON.stringify(expected) ? undefined : got
}
/** In the next page. */
async function finds(
  { tab }: Bench,
  volume: string,
  [script, expected]: readonly [string, string],
): Promise<string | undefined> {
  const got = await tab.evaluate(found, [volume, script] as const)
  return got === expected ? undefined : `the next page finds ${JSON.stringify(got)}`
}
const FIRST = ["cat /work/first", "first\n"] as const
const LATER = ["echo later >/work/later; sync; cat /work/later", "later\n"] as const

async function comesBack(bench: Bench): Promise<string | undefined> {
  const [volume, starting] = ["kept while starting", Starting.Program]
  const wrong = await inOwnPage(bench, async (page) => {
    await page.evaluate(begin, { volume, starting, where: Elsewhere.GoesBack })
    return isNoted(bench, WENT_ON)
  })
  return wrong ?? finds(bench, volume, FIRST)
}
/** The page isn't left: one that is left before it has its volume gives that start up. */
async function isStopped(bench: Bench): Promise<string | undefined> {
  const [volume, starting] = ["stopped while starting", Starting.Disk]
  const said = await inOwnPage(bench, async (page, tools) => {
    await page.evaluate(stand, { volume, starting, where: Elsewhere.Stays })
    await stopFor(tools, 0)
    return page.evaluate(whenSaved)
  })
  return said === SAVED ? finds(bench, volume, FIRST) : said
}
const leavesNothing =
  (starting: Starting) =>
  async (bench: Bench): Promise<string | undefined> => {
    const volume = `dropped while starting ${starting}`
    return inOwnPage(bench, async (page) => {
      await page.evaluate(begin, { volume, starting, where: Elsewhere.Stays })
      const wrong = (await isNoted(bench, LEFT)) ?? (await bench.tab.evaluate(drop, { starting }))
      return wrong ?? finds(bench, volume, LATER)
    })
  }

export const STARTING_CASES = [
  {
    name: `a page that is left while ${WORKERS[Starting.Program]} starts goes on when it comes back`,
    work: comesBack,
  },
  {
    name: `a tab that the browser stops while ${WORKERS[Starting.Disk]} starts goes on afterwards`,
    work: isStopped,
  },
]
  .concat(
    Object.values(Starting).map((starting) => ({
      name: `a page that is left while ${WORKERS[starting]} starts, and that the browser ends later, leaves nothing locked`,
      work: leavesNothing(starting),
    })),
  )
  .map((one) => ({ ...one, onlyIn: Engine.Chromium, isPlain: true }))
