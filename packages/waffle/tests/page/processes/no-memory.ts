/** What programs hear when the page has no WebAssembly memory left, in each browser, because each has its own error for it. */
import { join } from "node:path"
import type { Guest } from "../../kernel/runner/guests.ts"
import { kernelGuests, USUAL } from "../../kernel/runner/kernel-guests.ts"
import { KernelPage } from "../../kernel/runner/kernel-page.ts"
import { When } from "../../kernel/runner/names.ts"
import { PROGRAM_CASES } from "../../kernel/runner/places.ts"
import { Site } from "../../kernel/runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../../kernel/runner/suite.ts"
import type { TestRun } from "../../kernel/runner/test-run.ts"
import { lines } from "../../programs/case.ts"
import { LARGE } from "../../programs/processes/cases.ts"

const LIMIT_MS = 90_000
const LOOK_MS = 20
const programs: readonly Guest[] = ["no-memory", "try", "nodes"].map((name) => ({
  name,
  path: `/tests/processes/${name}`,
  source: join(PROGRAM_CASES, `processes/${name}.c`),
}))
/** 1 GiB for all programs, as a phone may have it, and a part of it for small ones. In pages of 64 KiB. */
const LITTLE = { pages: 1 << 14, spare: 1 << 12, small: 1 << 8 }

/** Takes every memory that the page has left, also what comes free later. It ends with its Worker. */
const HOG = `
const held = []
function fill() {
  try {
    for (;;) held.push(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  } catch {}
}
fill()
setInterval(fill, 5)
postMessage(held.length)`

/** Answers how many memories it got. */
function takeAll(source: string): Promise<number> {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
  const worker = new Worker(url)
  Object.assign(globalThis, { hog: worker })
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<number>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(message))
  })
}
function giveBack(): void {
  ;(globalThis as unknown as { readonly hog: Worker }).hog.terminate()
}
/** Waits for a line of the program that `begin` started, and answers everything so far. Nothing here may need a process. */
async function printed(page: KernelPage, wanted: RegExp): Promise<string> {
  for (;;) {
    const text = await page.call<string>("printed")
    if (wanted.test(text)) return text
    await Bun.sleep(LOOK_MS)
  }
}

const REFUSED = ["fork: ENOMEM", "spawn: ENOMEM", "exec: ENOMEM"]
const EXPECTED = lines(
  "fork: ok",
  "spawn: ok",
  "ready",
  ...REFUSED,
  ...REFUSED,
  "refused",
  "fork: ok",
  "spawn: ok",
  "exec: ok",
)
async function withoutMemory(page: KernelPage): Promise<string | undefined> {
  await page.boot()
  await page.call("begin", "exec /tests/processes/no-memory")
  await printed(page, /^(ready|status .*)$/m)
  await page.tab.evaluate(takeAll as (argument: never) => Promise<number>, HOG)
  try {
    await printed(page, /^(refused|status .*)$/m)
  } finally {
    await page.tab.evaluate(giveBack as (argument: never) => void, undefined)
  }
  const said = await printed(page, /^status .*$/m)
  return said.trimEnd() === `${EXPECTED}status 0` ? undefined : `it said:\n${said}`
}
async function withLittle(page: KernelPage): Promise<string | undefined> {
  await page.boot({ host: { memory: LITTLE } })
  const tests = "PATH=$PATH:/tests/processes"
  const { out } = await page.sh(`${tests}; nodes program large ${LARGE}; try ./large; echo hello | cat`)
  const wanted = lines("exec: ENOMEM", "spawn: ENOMEM", "hello")
  return out === wanted ? undefined : `it said:\n${out}`
}
const CASES = [
  { name: "without memory nothing starts and nobody ends, and later all goes on", play: withoutMemory },
  { name: "a program that may get too large is refused, and others run", play: withLittle },
]

const suite: Suite = {
  about: "What programs hear when there is no WebAssembly memory left",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL).concat(programs),
  async run(run: TestRun) {
    const page = await KernelPage.open(run)
    for (const { name, play } of run.choose(CASES)) await page.test(name, () => play(page), LIMIT_MS)
  },
}
export default suite
