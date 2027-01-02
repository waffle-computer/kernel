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

/** Takes every memory that the page has left. It ends with its Worker. */
const HOG = `
const held = []
function fill() {
  try {
    for (;;) held.push(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  } catch {}
}
fill()
postMessage(held.length)`
/** The same with what comes free later. */
const GREEDY_HOG = `${HOG}
setInterval(fill, 5)`

/** The page loads it for the first `fork` of a program that the build has not prepared. */
const TOOL = "/wafflify.wasm"
/** The server has the tool all the time, but for one case it answers when that wants it. */
class HeldTool {
  private held: { readonly asked: () => void; readonly mayCome: Promise<undefined> } | undefined
  readonly respond = (path: string): Promise<undefined> | undefined => {
    if (path !== TOOL || !this.held) return undefined
    this.held.asked()
    return this.held.mayCome
  }
  hold(): { readonly isAsked: Promise<void>; readonly comes: () => void } {
    const asked = Promise.withResolvers<void>()
    const may = Promise.withResolvers<undefined>()
    this.held = { asked: asked.resolve, mayCome: may.promise }
    const comes = (): void => {
      this.held = undefined
      may.resolve(undefined)
    }
    return { isAsked: asked.promise, comes }
  }
}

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
  ;(globalThis as unknown as { readonly hog?: Worker }).hog?.terminate()
}
const takes = (page: KernelPage, hog: string): Promise<number> =>
  page.tab.evaluate(takeAll as (argument: never) => Promise<number>, hog)
const givesBack = (page: KernelPage): Promise<void> =>
  page.tab.evaluate(giveBack as (argument: never) => void, undefined)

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
  "several at once: right",
  "refused",
  "spawn again: ok",
  "fork again: ok",
  "exec again: ok",
)
/** `script` runs the program, and says how it ended. */
async function withoutMemory(page: KernelPage, script: string): Promise<string | undefined> {
  await page.boot()
  await page.call("begin", script)
  await printed(page, /^(ready|status .*)$/m)
  await takes(page, GREEDY_HOG)
  try {
    await printed(page, /^(refused|status .*)$/m)
  } finally {
    await givesBack(page)
  }
  const said = await printed(page, /^status .*$/m)
  // What the kernel tells the page comes behind that.
  return said.startsWith(`${EXPECTED}status 0`) ? undefined : `it said:\n${said}`
}
/** In pages of 64 KiB. No Worker keeps an instance that has grown so much. */
const TOO_MUCH_GROWTH = 128
/** Their Workers keep the instance of the first one, and let go that of the second. Neither forks. */
const LEFT_BEHIND = ["exec cat </dev/null", `exec memory grow ${TOO_MUCH_GROWTH}`]
const SAID = ["", "zeros\n"]
/** All that is left when the tool comes is what Workers only keep, and what their engines have not collected yet. */
async function firstFork(page: KernelPage, tool: HeldTool): Promise<string | undefined> {
  await page.boot()
  const { isAsked, comes } = tool.hold()
  try {
    const before = await Promise.all(
      LEFT_BEHIND.concat(LEFT_BEHIND, LEFT_BEHIND).map((script) => page.sh(script)),
    )
    const wrong = before.find(({ out, status }, i) => status !== 0 || out !== SAID[i % SAID.length])
    if (wrong) return `a program before it ended with ${wrong.status} and said:\n${wrong.out}`
    const ended = page.sh("exec /usr/bin/forker")
    const early = await Promise.race([isAsked, ended])
    if (early) return `it did not ask the server for the tool:\n${early.out}`
    await takes(page, HOG)
    comes()
    const { out } = await ended
    return out === "child\nparent of 3\n" ? undefined : `it said:\n${out}`
  } finally {
    comes()
    await givesBack(page)
  }
}
/** In so many loops at once, one after the other. Chromium has room for about 124 memories. */
const AT_ONCE = 4
const STARTS = 150
const loopOf = (command: string): string => `(i=0; refused=0
  while [ $i -lt ${STARTS} ]; do ${command} || refused=$((refused+1)); i=$((i+1)); done 2>/dev/null
  echo "$i starts, $refused refused") &`
/** Other programs need memory beside them. */
const START_MANY = Array<string>(AT_ONCE)
  .fill(loopOf(`jsguest -e "os.exit(0)"`))
  .concat(loopOf(`[ "$(echo all | cat | cat | cat)" = all ]`), "wait")
  .join("\n")
/**
 * Each program with an adapter has a Worker and a memory of its own, and both go with it. These stand still at their end, and Chromium
 * lets such a Worker go on for two seconds.
 */
async function manyAdapters(page: KernelPage): Promise<string | undefined> {
  await page.boot({ workers: 4, runners: 4, host: { lanes: ["jsguest"] } })
  const { out } = await page.sh(START_MANY)
  const wanted = `${STARTS} starts, 0 refused\n`.repeat(AT_ONCE + 1)
  return out === wanted ? undefined : `it said:\n${out}`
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
/** WebKit gives as many memories as one asks for. */
const LIMITED = [Engine.Chromium, Engine.Firefox]
const CASES = [
  // The first one, because after any other fork the browser has the tool in its cache.
  {
    name: "a first fork gets the memory that Workers only keep or have let go",
    play: firstFork,
    engines: LIMITED,
  },
  {
    name: "programs with adapters start hundreds of times, four at once",
    play: manyAdapters,
  },
  {
    name: "a program whose memory may have 3.75 GiB works above 2 GiB",
    play: large,
  },
  {
    name: "a program that needs more than there is gets ENOMEM, and others run",
    play: withLittle,
  },
  {
    name: "without memory nothing starts and nobody ends, and later all goes on",
    play: (page: KernelPage) => withoutMemory(page, "exec /tests/processes/no-memory"),
    engines: LIMITED,
  },
  {
    name: "nor in the background, where other Workers start the programs",
    play: (page: KernelPage) => withoutMemory(page, "/tests/processes/no-memory & wait $!"),
    engines: LIMITED,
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
  guests: () => kernelGuests(...USUAL, "forker", "jsguest").concat(programs),
  async run(run: TestRun) {
    const tool = new HeldTool()
    const page = await KernelPage.open(run, { respond: tool.respond })
    const able = CASES.filter(({ engines = BROWSERS }) => engines.includes(run.plan.engine))
    for (const { name, play } of run.choose(able))
      await run.test(name, () => play(page, tool), {
        limitMs: LIMIT_MS,
        describe: () => page.describe(),
        recover: () => page.again(),
      })
  },
}
export default suite
