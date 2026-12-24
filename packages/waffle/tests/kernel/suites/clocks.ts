/**
 * A page and Workers whose clocks began at a time that is wrong, as after somebody set the computer's clock, or when a
 * Worker was held up between the two readings that its browser takes. Programs in all of them must see one clock.
 */
import { join } from "node:path"
import { untilObserved } from "../../../testing/page-wait.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { type Ended, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { planned } from "../runner/plan.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const LIMIT_MS = 40_000
/** Two clocks may be apart by the steps in which browsers count, which are 20 us at the most. */
const CLOSE_MS = 0.2
/** `Date.now` has whole milliseconds, and what follows it is right within two. */
const DATE_MS = 3
/** Also a computer with too much to do isn't later than this. */
const LATE_MS = 10_000
/** `/proc` has hundredths of a second. */
const STEP_MS = 10
const SENT = 200
const TIMER_MS = 200
const JUMP_MS = 3_600_000
const SEEN_MS = 10_000
/** Of a program that its alarm has ended. */
const ALARMED = 142

const PAGE = "/page.js"
/**
 * How much later than it did the page and each Worker believe to have begun, Workers in the order in which the page
 * starts them. The page is an hour off, as after the computer has slept. So a moment of the computer's clock that a
 * program names is never by chance the same number on the clock that all share.
 */
type Skews = Readonly<Record<string, readonly number[]>>
const SKEWS: Readonly<Record<string, Skews>> = {
  /** The computer's clock was set between their starts. */
  "clocks 20 s apart": {
    [PAGE]: [JUMP_MS],
    "/worker.js": [20_000, -20_000],
    "/lane-worker.js": [-15_000],
    "/runner.js": [-15_000],
  },
  /** Workers that were held up for a moment. */
  "clocks 5 ms apart": {
    [PAGE]: [-JUMP_MS],
    "/worker.js": [5, -5],
    "/lane-worker.js": [-5],
    "/runner.js": [5],
  },
}
const CHANNEL = "the computer's clock"
/** Goes before the script of the page or a Worker, so that nothing in it has read a clock yet. */
const skewed = (ms: number): string => `
Object.defineProperty(performance, "timeOrigin", { value: performance.timeOrigin + ${ms} })
`
/** For Workers, whose computer's clock is off by `ms` and can be set. The page sees the right one. */
const settable = (ms: number): string => `
{
  const { now } = Date
  let set = ${ms}
  Date.now = () => now() + set
  new BroadcastChannel(${JSON.stringify(CHANNEL)}).onmessage = ({ data }) => (set = data)
}
`
enum Clock {
  Real,
  Monotonic,
}
const CLOCKS = [Clock.Monotonic, Clock.Real]
/** How much too early a deadline of each may be, because two Workers read it. */
const EARLY_MS: Readonly<Record<Clock, number>> = {
  [Clock.Monotonic]: CLOSE_MS,
  [Clock.Real]: DATE_MS,
}

interface Told {
  readonly monotonic: number
  readonly real: number
  readonly up: number
  readonly sysinfo: number
  /** How long the system had run when the process began. */
  readonly born: number
}
/** Where a program can run. The page starts the shell of the last one in the first Worker. */
const Place = { First: "the first Worker", Second: "the second Worker", Lane: "a lane" } as const
type Place = (typeof Place)[keyof typeof Place]
const programIn = (place: Place): string => (place === Place.Lane ? "clock-lane" : "clock")

class Clocks {
  /** How much the computer's clock is off in Workers. */
  set = 0
  /** What the page's clock said before the system began. */
  opened = 0
  page!: KernelPage
  async sh(script: string, place: Place = Place.First): Promise<Ended> {
    if (place !== Place.Second) return this.page.sh(script)
    return this.page.call("on", 1, "sh", script, {})
  }
  /** Runs a script that must work, and answers what it prints. */
  async output(script: string, place?: Place): Promise<string> {
    const { out, err, status } = await this.sh(script, place)
    if (status !== 0) throw new Error(`${script}: status ${status} ${err}`)
    return out.trim()
  }
  async told(place: Place): Promise<Told> {
    const said = await this.output(`${programIn(place)} says`, place)
    const [monotonic, real, up, sysinfo, born] = said.split(" ").map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ]
    return { monotonic: monotonic / 1e6, real: real / 1e6, up, sysinfo: sysinfo * 1000, born }
  }
  /** What the page says at this moment. */
  here = (): Promise<{ shared: number; date: number }> =>
    this.page.tab.evaluate(
      () => ({ shared: performance.timeOrigin + performance.now(), date: Date.now() }),
      undefined,
    )
  /** Sets the computer's clock for all Workers, and waits until programs see that everywhere. */
  async setBy(ms: number): Promise<void> {
    // For Workers that start from now on.
    this.set = ms
    await this.page.tab.page.evaluate(
      ([channel, set]) => new BroadcastChannel(channel).postMessage(set),
      [CHANNEL, ms] as const,
    )
    const isSeen = async (place: Place): Promise<boolean> => {
      const { date } = await this.here()
      const ahead = (await this.told(place)).real - date
      return isBetween(ahead, ms - DATE_MS, ms + LATE_MS)
    }
    for (const place of Object.values(Place))
      await untilObserved(() => isSeen(place), `a clock set by ${ms} ms in ${place}`, SEEN_MS)
  }
}

const isBetween = (value: number, least: number, most: number): boolean =>
  value >= least && value <= most
const shown = (what: string, value: number, least: number, most: number): string =>
  `${what}: ${value.toFixed(3)} is not between ${least.toFixed(3)} and ${most.toFixed(3)}`

/** One program after the other, in each of the Workers, and all between two looks at the page's clock. */
async function inTurn(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  let least = (await clocks.here()).shared
  // The system began at one moment, whoever is asked how long ago that was. Each answer says it better.
  const start = { least: clocks.opened, most: least }
  const places = Object.values(Place)
  for (const place of places.concat(places)) {
    const before = await clocks.here()
    const told = await clocks.told(place)
    const after = await clocks.here()
    const expect = (what: string, value: number, from: number, to: number): void => {
      if (!isBetween(value, from, to)) wrong.push(shown(`${place}: ${what}`, value, from, to))
    }
    expect("CLOCK_MONOTONIC", told.monotonic, least - CLOSE_MS, after.shared + CLOSE_MS)
    expect("CLOCK_REALTIME", told.real, before.date - DATE_MS, after.date + DATE_MS)
    least = told.monotonic
    const began = told.monotonic - told.up
    const took = after.shared - before.shared
    expect("the start by /proc/uptime", began, start.least - took, start.most + STEP_MS)
    start.least = Math.max(start.least, began - STEP_MS)
    start.most = Math.min(start.most, began + took)
    expect("sysinfo", told.sysinfo, told.up - STEP_MS, told.up + took + 1000)
    expect("the process's start", told.born, told.up - took - STEP_MS, told.up + STEP_MS)
  }
  return wrong.join("\n")
}
/** The Worker that a program begins in, that program, and the one that it becomes in another Worker. */
const MOVES = [Place.First, Place.Second].flatMap((place) => [
  [place, "clock", "clock-lane"] as const,
  [place, "clock-lane", "clock"] as const,
])
/** A time that goes through a pipe from one Worker to the other. */
async function handed(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  for (const [place, from, to] of MOVES) {
    const least = Number(await clocks.output(`${from} sends ${SENT} | ${to} receives`, place))
    if (!isBetween(least / 1000, -CLOSE_MS, 4))
      wrong.push(shown(`${place}: ${from} to ${to}`, least / 1000, -CLOSE_MS, 4))
  }
  return wrong.join("\n")
}
/** Asks for some lateness on a clock in microseconds, and says so when it isn't one. */
async function late(clocks: Clocks, clock: Clock, script: string, place: Place): Promise<string[]> {
  const ms = Number(await clocks.output(script, place)) / 1000
  const isRight = isBetween(ms, -EARLY_MS[clock], LATE_MS)
  return isRight ? [] : [shown(`${place}: ${script}`, ms, -EARLY_MS[clock], LATE_MS)]
}
/** What the page's clock says about a script that lasts as long as its timer. */
async function lasts(clocks: Clocks, clock: Clock, what: string, script: () => Promise<unknown>) {
  const before = await clocks.here()
  await script()
  const ms = (await clocks.here()).shared - before.shared
  const least = TIMER_MS - EARLY_MS[clock]
  return isBetween(ms, least, LATE_MS) ? [] : [shown(what, ms, least, LATE_MS)]
}
/** A timer that one program sets and another one waits for. */
async function timers(clocks: Clocks, asked: readonly Clock[] = CLOCKS): Promise<string> {
  const wrong: string[] = []
  for (const clock of asked)
    for (const isAbsolute of [0, 1])
      for (const [place, from, to] of MOVES) {
        const script = `${from} sets ${clock} ${isAbsolute} ${TIMER_MS} /usr/bin/${to}`
        const lasted = await lasts(clocks, clock, `${place}: ${script}`, async () =>
          wrong.push(...(await late(clocks, clock, script, place))),
        )
        wrong.push(...lasted)
      }
  return wrong.join("\n")
}
/** Until a moment of a clock that the program has read before. */
async function sleeps(clocks: Clocks, asked: readonly Clock[] = CLOCKS): Promise<string> {
  const wrong: string[] = []
  for (const place of Object.values(Place))
    for (const clock of asked) {
      const script = `${programIn(place)} sleeps ${clock} ${TIMER_MS}`
      wrong.push(...(await late(clocks, clock, script, place)))
    }
  return wrong.join("\n")
}
/** The Worker that answers lanes doesn't wake a program for its alarm yet, so only the ones that leave a lane are here. */
const ALARM_MOVES = MOVES.filter(([, , to]) => to === "clock")
/** An alarm goes on when its program becomes another one, also in another Worker. */
async function alarms(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  for (const [place, from, to] of ALARM_MOVES) {
    const script = `${from} alarms ${TIMER_MS} /usr/bin/${to}`
    const lasted = await lasts(clocks, Clock.Monotonic, `${place}: ${script}`, async () => {
      const { status } = await clocks.sh(script, place)
      if (status !== ALARMED) wrong.push(`${place}: ${script}: status ${status}`)
    })
    wrong.push(...lasted)
  }
  return wrong.join("\n")
}
/** Somebody sets the computer's clock. `date` and its deadlines follow it, and nothing else does. */
async function wallClockSet(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  const before = await clocks.told(Place.First)
  for (const ms of [JUMP_MS, -JUMP_MS]) {
    await clocks.setBy(ms)
    const { monotonic } = await clocks.told(Place.First)
    const most = (await clocks.here()).shared + CLOSE_MS
    if (!isBetween(monotonic, before.monotonic, most))
      wrong.push(shown("CLOCK_MONOTONIC", monotonic, before.monotonic, most))
    const ended = [await timers(clocks, [Clock.Real]), await sleeps(clocks, [Clock.Real])]
    wrong.push(...ended.filter((text) => text !== "").map((text) => `set by ${ms} ms: ${text}`))
  }
  await clocks.setBy(0)
  return wrong.join("\n")
}
const CASES: Readonly<Record<string, (clocks: Clocks) => Promise<string | undefined>>> = {
  "programs one after the other": inTurn,
  "a time through a pipe": handed,
  "a timer that another program waits for": (clocks) => timers(clocks),
  "a sleep until a moment": (clocks) => sleeps(clocks),
  "an alarm that moves": alarms,
}
const JUMP = "the computer's clock is set while programs run"
const LOOKS = 1_000_000
/** Never wrong. It says how long a program needs for one look at a clock. */
const costs =
  (run: TestRun) =>
  async (clocks: Clocks): Promise<undefined> => {
    for (const place of [Place.First, Place.Lane]) {
      // The engine compiles the loop well only after a while.
      const program = `${programIn(place)} costs ${LOOKS}`
      await clocks.output(program)
      const [monotonic, real] = (await clocks.output(program)).split(" ")
      run.note(`one look in ${place}: CLOCK_MONOTONIC ${monotonic} ns, CLOCK_REALTIME ${real} ns`)
    }
  }

/** A test is right when it answers nothing. */
const said = (wrong: string | undefined): string | undefined => (wrong === "" ? undefined : wrong)

async function testClocks(run: TestRun): Promise<void> {
  const { part, folder } = run.plan
  const skews = SKEWS[part]!
  const all: Record<string, (clocks: Clocks) => Promise<string | undefined>> = { ...CASES }
  if (part === Object.keys(SKEWS)[0])
    Object.assign(all, { [JUMP]: wallClockSet, "what a look at a clock costs": costs(run) })
  const chosen = run.choose(
    Object.keys(all).map((name) => ({ name: `${part}: ${name}`, work: all[name]! })),
  )
  if (chosen.length === 0) return
  const asked = new Map<string, number>()
  const clocks = new Clocks()
  const respond = async (path: string): Promise<Response | undefined> => {
    const list = skews[path]
    if (!list) return undefined
    const count = asked.get(path) ?? 0
    asked.set(path, count + 1)
    const script = await Bun.file(join(planned.site(folder, Site.New), path)).text()
    const settings = path === PAGE ? "" : settable(clocks.set)
    return new Response(skewed(list[count % list.length]!) + settings + script, {
      headers: { "content-type": "text/javascript", "cache-control": "no-store" },
    })
  }
  clocks.page = await KernelPage.open(run, {
    respond: (path) => (skews[path] ? respond(path) : undefined),
  })
  clocks.opened = (await clocks.here()).shared
  await clocks.page.boot({
    workers: 2,
    warm: 2,
    runners: 1,
    // The second Worker is there to the end, also when it has nothing to do for long.
    restMs: LIMIT_MS * chosen.length,
    host: { lanes: ["clock-lane"] },
  })
  for (const { name, work } of chosen)
    await clocks.page.test(name, async () => said(await work(clocks)), LIMIT_MS)
  if (Object.keys(skews).some((path) => !asked.has(path)))
    throw new Error("some Worker got the script without a skew")
}
const suite: Suite = {
  about: "Workers whose clocks began at a wrong time, and a computer whose clock is set",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(SKEWS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests("clock", "clock-lane"),
  run: testClocks,
}
export default suite
