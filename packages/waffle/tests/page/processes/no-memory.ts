/** What programs hear when the page has no WebAssembly memory left, in each browser, because each has its own error for it. */
import { basename, join } from "node:path"
import type { Guest } from "../../kernel/runner/guests.ts"
import { kernelGuests, USUAL } from "../../kernel/runner/kernel-guests.ts"
import { KernelPage } from "../../kernel/runner/kernel-page.ts"
import { Engine, When } from "../../kernel/runner/names.ts"
import { PROGRAM_CASES } from "../../kernel/runner/places.ts"
import { Site } from "../../kernel/runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../../kernel/runner/suite.ts"
import type { TestRun } from "../../kernel/runner/test-run.ts"
import { lines } from "../../programs/case.ts"

const LIMIT_MS = 90_000
const LOOK_MS = 20
/** Three of these fit into the limit. */
const PATIENCE_MS = 25_000
const LARGE = "/tests/processes/large"
/** Without threads, because those have a smaller limit of their own. */
const WIDE = "/tests/processes/wide"
const guest = (path: string, source: string, flags: readonly string[] = []): Guest => ({
  name: basename(path),
  path,
  source: join(PROGRAM_CASES, "processes", source),
  flags,
})
const programs: readonly Guest[] = [
  guest("/tests/processes/no-memory", "no-memory.c"),
  guest("/tests/processes/try", "try.c"),
  guest(LARGE, "large.c", ["-Wl,--initial-memory=1073741824", "-Wl,--max-memory=4026531840"]),
  guest(WIDE, "show.c", ["-Wl,--initial-memory=134217728"]),
]
/** 128 MiB for all programs, and half of it for small ones, so `wide` alone is too much. In pages of 64 KiB. */
const LITTLE = { pages: 1 << 11, spare: 1 << 10, small: 1 << 8 }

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
  const end = performance.now() + PATIENCE_MS
  let text = ""
  while (performance.now() < end) {
    text = await page.call<string>("printed")
    if (wanted.test(text)) return text
    await Bun.sleep(LOOK_MS)
  }
  throw new Error(`it doesn't say ${wanted.source}, only:\n${text}`)
}

const EXPECTED = lines(
  "spawn again: ok",
  "fork again: ok",
  "exec again: ok",
  "ready",
  "spawn: right",
  "a program was refused: 1",
  "fork: right",
  "exec: right",
  "refused",
  "spawn again: ok",
  "fork again: ok",
  "exec again: ok",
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
  const { out } = await page.sh(`/tests/processes/try ${WIDE}; echo hello | cat`)
  const wanted = lines("exec: ENOMEM", "spawn: ENOMEM", "hello")
  return out === wanted ? undefined : `it said:\n${out}`
}
async function large(page: KernelPage): Promise<string | undefined> {
  await page.boot()
  const { out, status } = await page.sh(`exec ${LARGE}`)
  return out === "LARGE_MEMORY_OK\n" && status === 0
    ? undefined
    : `status ${status}, it said:\n${out}`
}
const ENDS = "a program that gets no memory ends with signal 9, and nobody hears why"
const CASES = [
  {
    name: "a program whose memory may have 3.75 GiB works above 2 GiB",
    play: large,
    known: "no program with threads gets more than 256 MiB",
  },
  {
    name: "a program that needs more than there is gets ENOMEM, and others run",
    play: withLittle,
    known: ENDS,
  },
  {
    name: "without memory nothing starts and nobody ends, and later all goes on",
    play: withoutMemory,
    known: `${ENDS}. So does one that only wants to fork`,
    /** WebKit gives as many memories as one asks for. */
    engines: [Engine.Chromium, Engine.Firefox],
  },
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
    const able = CASES.filter(({ engines = BROWSERS }) => engines.includes(run.plan.engine))
    for (const { name, play, known } of run.choose(able))
      await run.test(name, () => play(page), {
        limitMs: LIMIT_MS,
        known,
        describe: () => page.describe(),
        recover: () => page.again(),
      })
  },
}
export default suite
