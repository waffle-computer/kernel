/**
 * A page is left while one of its Workers is only just starting, and Chromium keeps it. It must not be the runtime that ends such a page,
 * and once the browser ends it nothing of it may be left.
 */
import { untilObserved } from "../../../testing/page-wait.ts"
import { Elsewhere, GIVEN_UP, Starting, type StartPlan } from "../../page/page-life/kept-plan.ts"
import type { KeptPage } from "../../page/page-life/kept.ts"
import type { KeptStart } from "../../page/page-life/kept-start.ts"
import type { LifeOfPage } from "../page/api/life/in-page.ts"
import { Engine } from "../runner/names.ts"
import { type Bench, inOwnPage } from "./page-life-stopped.ts"

interface InPage {
  readonly life: LifeOfPage
  readonly kept: KeptPage
  readonly keptStart: KeptStart
}
/** For what hangs. All of it takes a few seconds. */
const LIMIT_MS = 60_000
const LEFT = ["leaves", "freeze while a Worker starts"]
const WENT_ON: Readonly<Record<Starting, readonly string[]>> = {
  [Starting.Program]: LEFT.concat("back", "saved", "over"),
  [Starting.Disk]: LEFT.concat("back", GIVEN_UP, "saved", "over"),
}
const GOES_ON: Readonly<Record<Starting, string>> = {
  [Starting.Program]: "goes on when it comes back",
  [Starting.Disk]: "comes back, and can start its runtime again",
}
const WORKERS: Readonly<Record<Starting, string>> = {
  [Starting.Program]: "the Worker of its program",
  [Starting.Disk]: "its disk Worker",
}

/** These run in the page. */
const begin = (plan: StartPlan): void => (globalThis as unknown as InPage).keptStart.begin(plan)
const drop = (): Promise<string | undefined> => (globalThis as unknown as InPage).keptStart.drop()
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
async function finds(
  { tab }: Bench,
  volume: string,
  expected: string,
): Promise<string | undefined> {
  const script = "cd /work; ls; echo later >later; sync; cat later"
  const got = await tab.evaluate(found, [volume, script] as const)
  return got === expected ? undefined : `the next page finds ${JSON.stringify(got)}`
}
const goesOn =
  (starting: Starting) =>
  async (bench: Bench): Promise<string | undefined> => {
    const volume = `kept while starting ${starting}`
    const wrong = await inOwnPage(bench, async (page) => {
      await page.evaluate(begin, { volume, starting, where: Elsewhere.GoesBack })
      return isNoted(bench, WENT_ON[starting])
    })
    return wrong ?? finds(bench, volume, "cat /work/first", "first\n")
  }
const leavesNothing =
  (starting: Starting) =>
  async (bench: Bench): Promise<string | undefined> => {
    const volume = `dropped while starting ${starting}`
    return inOwnPage(bench, async (page) => {
      await page.evaluate(begin, { volume, starting, where: Elsewhere.Stays })
      const wrong = (await isNoted(bench, LEFT)) ?? (await bench.tab.evaluate(drop, undefined))
      return (
        wrong ?? finds(bench, volume, "cd /work; echo later >later; sync; cat later", "later\n")
      )
    })
  }

export const STARTING_CASES = Object.values(Starting)
  .flatMap((starting) => [
    {
      name: `a page that is left while ${WORKERS[starting]} starts ${GOES_ON[starting]}`,
      work: goesOn(starting),
    },
    {
      name: `a page that is left while ${WORKERS[starting]} starts, and that the browser ends later, leaves nothing locked`,
      work: leavesNothing(starting),
    },
  ])
  .map((one) => ({ ...one, onlyIn: Engine.Chromium, isPlain: true }))
