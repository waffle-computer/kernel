/** How long a program from outside takes until it has run, by its size, and what somebody who types notices of it. */
import { FOLDER } from "../foreign/attempt.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const SIZES_MB = [1, 10, 40]
const ROUNDS = 5
/** Room for the largest of them twice, in pages of 4 KiB. */
const DISK_PAGES = 24_576
const LIMIT_MS = 5 * MINUTE_MS
const PATH = "/sized/"
const FILE = `${FOLDER}/sized`

/** A new program each time, so that nothing of the last one is used again. */
async function measure(page: KernelPage, mb: number, round: number): Promise<Times> {
  await page.tab.evaluate(
    (async ([url, path]: [string, string]) => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
      const { lab } = globalThis as unknown as { lab: (...args: unknown[]) => Promise<unknown> }
      await lab("put", path, bytes, 0o755)
    }) as (argument: never) => Promise<void>,
    [`${PATH}${mb}/${round}`, FILE],
  )
  const typing = page.tab.evaluate(typeFor as (argument: never) => Promise<number>, "typed")
  const first = await page.sh(FILE)
  await page.tab.evaluate(
    (() => {
      ;(globalThis as unknown as { typed: boolean }).typed = true
    }) as (argument: never) => void,
    undefined,
  )
  const delay = await typing
  const again = await page.sh(FILE)
  for (const { status, err } of [first, again])
    if (status !== 0) throw new Error(`status ${status}, ${err}`)
  return { first: first.ms, again: again.ms, delay }
}
interface Times {
  readonly first: number
  readonly again: number
  readonly delay: number
}
/** Runs in the page: types one key after the other until `flag` is set, and answers the longest time until a key was back. */
async function typeFor(flag: string): Promise<number> {
  const page = globalThis as unknown as Record<string, unknown> & {
    lab: (...args: unknown[]) => Promise<unknown>
  }
  page[flag] = false
  let longest = 0
  while (page[flag] !== true) {
    const typed = performance.now()
    await page.lab("key")
    longest = Math.max(longest, performance.now() - typed)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return longest
}
const middle = (values: readonly number[]): number =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!
const suite: Suite = {
  about: "How long a program from outside takes to start, by its size",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["all"],
  limitMs: 20 * MINUTE_MS,
  when: When.Night,
  isHidden: true,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  async run(run: TestRun): Promise<void> {
    // Each part of every suite loads this file, and only this one needs the programs.
    const { sized } = await import("../foreign/sized.ts")
    const respond = (path: string): Response | undefined => {
      if (!path.startsWith(PATH)) return undefined
      const [mb, round] = path.slice(PATH.length).split("/").map(Number) as [number, number]
      return new Response(sized(mb * 1e6, round))
    }
    const page = await KernelPage.open(run, { respond })
    await page.boot({ pages: DISK_PAGES })
    await page.call("echoStart")
    for (const { name, mb } of run.choose(
      SIZES_MB.map((size) => ({ name: `${size} MB`, mb: size })),
    ))
      await page.test(
        name,
        async () => {
          const all: Times[] = []
          for (let round = 0; round < ROUNDS; round++) all.push(await measure(page, mb, round))
          const [first, again] = [all.map((each) => each.first), all.map((each) => each.again)]
          const longest = Math.max(...all.map(({ delay }) => delay))
          run.note(
            `${name}: ${middle(first).toFixed(0)} ms (${Math.min(...first).toFixed(0)} to ${Math.max(...first).toFixed(0)}), ` +
              `once more ${middle(again).toFixed(1)} ms, a key at most ${longest.toFixed(1)} ms late`,
          )
        },
        LIMIT_MS,
      )
  },
}
export default suite
