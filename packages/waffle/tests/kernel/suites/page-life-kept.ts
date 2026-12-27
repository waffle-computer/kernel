/**
 * A page is left in the middle of a save, and somebody goes back to it. Chromium keeps such a page and stops its Workers. The rest of the
 * save was given up, so what it had written has to go to the disk once more.
 */
import { untilObserved } from "../../../testing/page-wait.ts"
import type { KeptPage } from "../../page/page-life/kept.ts"
import {
  CUT_OFF_BYTES,
  IN_ROWS,
  Next,
  PAGE_BYTES,
  PAGES,
  type Plan,
} from "../../page/page-life/kept-plan.ts"
import type { LifeOfPage } from "../page/api/life/in-page.ts"
import { Engine } from "../runner/names.ts"
import { type Bench, inOwnPage } from "./page-life-stopped.ts"

interface InPage {
  readonly life: LifeOfPage
  readonly kept: KeptPage
}
/** For what hangs. All of it takes a few seconds. */
const LIMIT_MS = 60_000
/** With such a disk a write for each page would take more than that. */
const SLOW_MS = 100
const CUT = "freeze in the middle of a save"
const SAVED = ["back", "saved", IN_ROWS, "saved", "over"]

/** These run in the page. */
const begin = (plan: Plan): void => (globalThis as unknown as InPage).kept.begin(plan)
const notes = (): readonly string[] => (globalThis as unknown as InPage).kept.notes()
const found = async ([name, script]: readonly [string, string]): Promise<string> => {
  const { life } = globalThis as unknown as InPage
  const failure = await life.begin({ filesystem: { storage: "opfs", name } })
  return failure ?? life.sh(script)
}

async function notesOf(bench: Bench, plan: Plan): Promise<readonly string[]> {
  const { tab } = bench
  return inOwnPage(bench, async (page) => {
    await page.evaluate(begin, plan)
    const isOver = async (): Promise<boolean> =>
      (await tab.evaluate(notes, undefined)).at(-1) === SAVED.at(-1)
    await untilObserved(isOver, "the end", LIMIT_MS).catch(() => undefined)
    return tab.evaluate(notes, undefined)
  })
}
const comesBack =
  (next: Next, restMs: number, expected: readonly string[]) =>
  async (bench: Bench): Promise<string | undefined> => {
    const volume = `kept ${next} ${restMs}`
    const heard = await notesOf(bench, { volume, next, restMs })
    if (JSON.stringify(heard) !== JSON.stringify(expected)) return JSON.stringify(heard)
    return next === Next.Ends ? hasCutOff(bench, volume) : hasAll(bench, volume)
  }
async function hasAll({ tab }: Bench, volume: string): Promise<string | undefined> {
  const script = "cd /work; cat first; cmp one other; wc -c <one; tail -c 5 one; cat later"
  const got = await tab.evaluate(found, [volume, script] as const)
  const isRight = got === `first\n${PAGES * PAGE_BYTES}\n${PAGES}\nlater\n`
  return isRight ? undefined : `the next page finds ${JSON.stringify(got)}`
}
/** The program was ended before it had written everything. */
async function hasCutOff({ tab }: Bench, volume: string): Promise<string | undefined> {
  const got = await tab.evaluate(found, [volume, "cat /work/one /work/other | wc -c"] as const)
  return Number(got) >= CUT_OFF_BYTES
    ? undefined
    : `${got} bytes, and ${CUT_OFF_BYTES} were cut off`
}

export const KEPT_CASES = [
  {
    name: "a page that was left in the middle of a save and comes back saves everything",
    work: comesBack(Next.Saves, 0, ["leaves", CUT].concat(SAVED)),
  },
  {
    name: "a page that was left in the middle of a save and comes back saves everything, also on a disk that is slow at each write",
    work: comesBack(Next.Saves, SLOW_MS, ["leaves", CUT].concat(SAVED)),
  },
  {
    name: "a page that is left once more while it makes up for the save that was cut off still saves everything",
    work: comesBack(Next.IsLeftAgain, 0, ["leaves", CUT, "back", "leaves", CUT].concat(SAVED)),
  },
  {
    name: "a runtime that ends right after its page came back saves what was cut off",
    work: comesBack(Next.Ends, SLOW_MS, ["leaves", CUT, "back", IN_ROWS, "over"]),
  },
].map((one) => ({ ...one, onlyIn: Engine.Chromium, isPlain: true }))
