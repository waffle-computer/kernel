/**
 * The page collects garbage while programs sleep. In WebKit all heaps of a page share the threads that help with that,
 * and a Worker that falls asleep in the middle of its own collection keeps them. Then the page stands still until the
 * Worker wakes. So everything here that sleeps does it with a large heap, just after it has made a lot of garbage.
 */
import { join } from "node:path"
import { untilObserved } from "../../../testing/page-wait.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { planned } from "../runner/plan.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const LIMIT_MS = 60_000
/** A Worker sleeps for a second at the most before it looks again. The rest is for a slow computer. */
const LONGEST_PAUSE_MS = 5000
const ASLEEP_MS = 30_000
/** Only in some rounds a Worker falls asleep at the wrong moment. */
const ROUNDS = 16
const SLEEPERS = 3
const JAVASCRIPT = "text/javascript"

/** Says that a Worker has made its garbage and now goes to sleep. */
const ASLEEP = "asleep"
/**
 * Goes before the script of a Worker, so that what sleeps there finds this `Atomics.wait`. One that was woken and then
 * has nothing to do for a moment makes its garbage, once, and sleeps for as long as it wanted.
 */
const HEAVY = `
{
  const LIVE = 1_000_000, AT_ONCE = 200_000, LEAST_MS = 50, RANDOM_MS = 400, AGAIN_MS = 1000, IDLE_MS = 40
  const { wait } = Atomics
  const asleep = new BroadcastChannel(${JSON.stringify(ASLEEP)})
  let live, wasWoken = true
  // One long list, because a collector can't share the marking of it among threads.
  const makeGarbage = () => {
    if (!live) for (let i = 0; i < LIVE; i++) live = { next: live }
    let garbage = []
    for (const end = performance.now() + LEAST_MS + Math.random() * RANDOM_MS; performance.now() < end; ) {
      for (let i = 0; i < 1000; i++) garbage.push({ i })
      if (garbage.length > AT_ONCE) garbage = []
    }
    asleep.postMessage(0)
  }
  Atomics.wait = (words, at, expected, ms = Infinity) => {
    const result = wait.call(Atomics, words, at, expected, Math.min(ms, IDLE_MS))
    if (result !== "timed-out") wasWoken = true
    if (result !== "timed-out" || !(ms > IDLE_MS)) return result
    if (wasWoken) makeGarbage()
    wasWoken = false
    const end = wait.call(Atomics, words, at, expected, ms - IDLE_MS)
    if (end !== "timed-out") wasWoken = true
    return end
  }
  WAITS_FOR_EVENTS
}
`
/** One whose programs wait in its event loop makes its garbage there. */
const inEvents = "setInterval(makeGarbage, AGAIN_MS)"
const scriptBefore = (isAsleepInEvents: boolean): string =>
  HEAVY.replace("WAITS_FOR_EVENTS", isAsleepInEvents ? inEvents : "")

interface Sleeper {
  /** The Workers with a large heap. */
  readonly scripts: readonly string[]
  /** What sleeps in them. */
  readonly script: string
  /** What wakes them in each round, so that they fall asleep again. */
  readonly wakes: string
  /** How many Workers do. */
  readonly count: number
  readonly isAsleepInEvents?: boolean
}
/** Some of these programs, in place of those of the last round. */
const many = (program: string): string => `
  [ ! -e /tmp/pids ] || kill -9 $(cat /tmp/pids)
  for i in $(seq ${SLEEPERS}); do ${program} rests > /dev/null 2>&1 & echo $!; done > /tmp/pids`
const CASES: Readonly<Record<string, Sleeper>> = {
  "programs that wait for the event loop": {
    scripts: ["/worker.js"],
    script: many("clock"),
    wakes: ":",
    count: 1,
    isAsleepInEvents: true,
  },
  "programs behind lanes": {
    scripts: ["/runner.js"],
    script: many("clock-lane"),
    wakes: many("clock-lane"),
    count: SLEEPERS,
  },
  "the Worker that answers lanes": {
    scripts: ["/lane-worker.js"],
    script: ":",
    wakes: "clock-lane says > /dev/null",
    count: 1,
  },
  "the disk Worker": {
    scripts: ["/disk-worker.js"],
    script: ":",
    wakes: "echo more >> /work/file; sync",
    count: 1,
  },
}
/** Runs in the page: counts from now on how many Workers fell asleep. */
function count(channel: string): void {
  const page = globalThis as { asleep?: number }
  if (page.asleep === undefined) new BroadcastChannel(channel).onmessage = () => void page.asleep!++
  page.asleep = 0
}
interface Measured {
  readonly longest: number
}
/** Runs in the page: makes memories, and drops those of the round before. Answers its longest pause. */
async function collect(): Promise<Measured> {
  /** WebKit keeps only a few fast memories. A page that makes more collects garbage at once. */
  const MEMORIES = 12
  const LIVE_OBJECTS = 300_000
  const page = globalThis as { live?: unknown; held?: unknown }
  page.live ??= Array.from({ length: LIVE_OBJECTS }, (_, i) => ({ i, list: [i] }))
  const held: WebAssembly.Memory[] = []
  page.held = held
  let longest = 0
  for (let i = 0; i < MEMORIES; i++) {
    const began = performance.now()
    held.push(new WebAssembly.Memory({ initial: 1, maximum: 16 }))
    longest = Math.max(longest, performance.now() - began)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  return { longest }
}

async function sleepers(run: TestRun): Promise<void> {
  const chosen = run.choose(Object.entries(CASES).map(([name, sleeper]) => ({ name, sleeper })))
  if (chosen.length === 0) return
  let heavy: Sleeper = chosen[0]!.sleeper
  const respond = async (path: string): Promise<Response> => {
    const script = await Bun.file(join(planned.site(run.plan.folder, Site.New), path)).text()
    return new Response(scriptBefore(heavy.isAsleepInEvents === true) + script, {
      headers: { "content-type": JAVASCRIPT, "cache-control": "no-store" },
    })
  }
  const page = await KernelPage.open(run, {
    respond: (path) => (heavy.scripts.includes(path) ? respond(path) : undefined),
  })
  for (const { name, sleeper } of chosen) {
    let longest = 0
    const work = async (): Promise<string | undefined> => {
      heavy = sleeper
      await page.tab.reload()
      await page.boot({
        workers: 1,
        runners: SLEEPERS,
        volume: "sleepers",
        host: { lanes: ["clock-lane"] },
      })
      await page.sh(sleeper.script)
      for (let round = 0; round < ROUNDS; round++) {
        await page.tab.evaluate(count, ASLEEP)
        await page.sh(sleeper.wakes)
        const isAsleep = (): Promise<boolean> =>
          page.tab.evaluate(
            (least) => (globalThis as { asleep?: number }).asleep! >= least,
            sleeper.count,
          )
        await untilObserved(isAsleep, "all to fall asleep", ASLEEP_MS)
        const measured = await page.tab.evaluate(collect, undefined)
        longest = Math.max(longest, measured.longest)
      }
      return longest < LONGEST_PAUSE_MS ? undefined : `the page stood still for ${longest} ms`
    }
    await page.test(name, work, LIMIT_MS)
    run.note(`${name}: the longest pause of the page was ${Math.round(longest)} ms`)
  }
}
const suite: Suite = {
  about: "The page collects garbage while programs and Workers sleep",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["all"],
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests("clock", "clock-lane"),
  run: sleepers,
}
export default suite
