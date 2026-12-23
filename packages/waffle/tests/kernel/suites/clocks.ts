/**
 * Workers whose clocks began at a time that is wrong, as after somebody set the computer's clock, or when a Worker was
 * held up between the two readings that its browser takes. Programs in all of them must see one clock.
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

/** How much later than it did each Worker believes to have begun, in the order in which the page starts them. */
type Skews = Readonly<Record<string, readonly number[]>>
const SKEWS: Readonly<Record<string, Skews>> = {
  /** The computer's clock was set between their starts. */
  "clocks 20 s apart": {
    "/worker.js": [20_000, -20_000],
    "/lane-worker.js": [-15_000],
    "/runner.js": [-15_000],
  },
  /** Workers that were held up for a moment. */
  "clocks 5 ms apart": {
    "/worker.js": [5, -5],
    "/lane-worker.js": [-5],
    "/runner.js": [5],
  },
}
const CHANNEL = "the computer's clock"
/** Goes before the script of a Worker, so that nothing in it has read a clock yet. */
const skewed = (ms: number): string => `
Object.defineProperty(performance, "timeOrigin", { value: performance.timeOrigin + ${ms} })
{
  const { now } = Date
  let set = 0
  Date.now = () => now() + set
  new BroadcastChannel(${JSON.stringify(CHANNEL)}).onmessage = ({ data }) => (set = data)
}
`
enum Clock {
  Real,
  Monotonic,
}
const CLOCKS = [Clock.Monotonic, Clock.Real]

interface Told {
  readonly monotonic: number
  readonly real: number
  readonly up: number
  readonly sysinfo: number
}
/** Where a program can run. The page starts the shell of the last one in the first Worker. */
const Place = { First: "the first Worker", Second: "the second Worker", Lane: "a lane" } as const
type Place = (typeof Place)[keyof typeof Place]
const programIn = (place: Place): string => (place === Place.Lane ? "clock-lane" : "clock")

class Clocks {
  constructor(readonly page: KernelPage) {}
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
    const [monotonic, real, up, sysinfo] = (await this.output(`${programIn(place)} says`, place))
      .split(" ")
      .map(Number) as [number, number, number, number]
    return { monotonic: monotonic / 1e6, real: real / 1e6, up, sysinfo: sysinfo * 1000 }
  }
  /** What the page says at this moment. */
  here = (): Promise<{ shared: number; date: number }> =>
    this.page.tab.evaluate(
      () => ({ shared: performance.timeOrigin + performance.now(), date: Date.now() }),
      undefined,
    )
}

const isBetween = (value: number, least: number, most: number): boolean =>
  value >= least && value <= most
const shown = (what: string, value: number, least: number, most: number): string =>
  `${what}: ${value.toFixed(3)} is not between ${least.toFixed(3)} and ${most.toFixed(3)}`

/** One program after the other, in each of the Workers, and all between two looks at the page's clock. */
async function inTurn(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  let least = (await clocks.here()).shared
  let boot: { least: number; most: number } | undefined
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
    // The system began at one moment, whoever is asked how long ago that was.
    const began = told.monotonic - told.up
    const took = after.shared - before.shared
    boot ??= { least: began - STEP_MS, most: began + took + STEP_MS }
    expect("the start by /proc/uptime", began, boot.least - took, boot.most)
    // A lane has no such call yet.
    if (place !== Place.Lane)
      expect("sysinfo", told.sysinfo, told.up - STEP_MS, told.up + took + 1000)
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
/** Asks for some lateness in microseconds, and says so when it isn't one. */
async function late(clocks: Clocks, script: string, place?: Place): Promise<string[]> {
  const us = Number(await clocks.output(script, place))
  const isRight = isBetween(us / 1000, -CLOSE_MS, LATE_MS)
  return isRight ? [] : [shown(`${place ?? ""} ${script}`, us / 1000, -CLOSE_MS, LATE_MS)]
}
/** What the page's clock says about a script that lasts as long as its timer. */
async function lasts(clocks: Clocks, what: string, script: () => Promise<unknown>) {
  const before = await clocks.here()
  await script()
  const ms = (await clocks.here()).shared - before.shared
  return isBetween(ms, TIMER_MS, LATE_MS) ? [] : [shown(what, ms, TIMER_MS, LATE_MS)]
}
/** Behind a lane a program can wait for a timer that it was given, but not make one yet. */
const TIMER_MOVES = MOVES.filter(([, from]) => from === "clock")
/** A timer that one program sets and another one waits for. */
async function timers(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  for (const clock of CLOCKS)
    for (const isAbsolute of [0, 1])
      for (const [place, from, to] of TIMER_MOVES) {
        const script = `${from} sets ${clock} ${isAbsolute} ${TIMER_MS} /usr/bin/${to}`
        const lasted = await lasts(clocks, `${place}: ${script}`, async () =>
          wrong.push(...(await late(clocks, script, place))),
        )
        wrong.push(...lasted)
      }
  return wrong.join("\n")
}
/** Until a moment of a clock that the program has read before. */
async function sleeps(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  for (const place of Object.values(Place))
    for (const clock of CLOCKS)
      wrong.push(...(await late(clocks, `${programIn(place)} sleeps ${clock} ${TIMER_MS}`, place)))
  return wrong.join("\n")
}
/** The Worker that answers lanes doesn't wake a program for its alarm yet, so only the ones that leave a lane are here. */
const ALARM_MOVES = MOVES.filter(([, , to]) => to === "clock")
/** An alarm goes on when its program becomes another one, also in another Worker. */
async function alarms(clocks: Clocks): Promise<string> {
  const wrong: string[] = []
  for (const [place, from, to] of ALARM_MOVES) {
    const script = `${from} alarms ${TIMER_MS} /usr/bin/${to}`
    const lasted = await lasts(clocks, `${place}: ${script}`, async () => {
      const { status } = await clocks.sh(script, place)
      if (status !== ALARMED) wrong.push(`${place}: ${script}: status ${status}`)
    })
    wrong.push(...lasted)
  }
  return wrong.join("\n")
}
/** Somebody sets the computer's clock. `date` follows it, and nothing else does. */
async function wallClockSet(clocks: Clocks): Promise<string | undefined> {
  const { page } = clocks.page.tab
  const before = await clocks.told(Place.First)
  const setTo = (ms: number): Promise<void> =>
    page.evaluate(([channel, set]) => new BroadcastChannel(channel).postMessage(set), [
      CHANNEL,
      ms,
    ] as const)
  const ahead = async (): Promise<number> => {
    const [{ date }, { real }] = [await clocks.here(), await clocks.told(Place.First)]
    return real - date
  }
  await setTo(JUMP_MS)
  await untilObserved(
    async () => (await ahead()) >= JUMP_MS - DATE_MS,
    "the new time in a program",
    SEEN_MS,
  )
  const { monotonic } = await clocks.told(Place.First)
  const { shared } = await clocks.here()
  await setTo(0)
  await untilObserved(async () => (await ahead()) < LATE_MS, "the old time again", SEEN_MS)
  if (isBetween(monotonic, before.monotonic, shared + CLOSE_MS)) return undefined
  return shown("CLOCK_MONOTONIC", monotonic, before.monotonic, shared + CLOSE_MS)
}
const CASES: Readonly<Record<string, (clocks: Clocks) => Promise<string | undefined>>> = {
  "programs one after the other": inTurn,
  "a time through a pipe": handed,
  "a timer that another program waits for": timers,
  "a sleep until a moment": sleeps,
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

async function clocks(run: TestRun): Promise<void> {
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
  const respond = async (path: string): Promise<Response | undefined> => {
    const list = skews[path]
    if (!list) return undefined
    const count = asked.get(path) ?? 0
    asked.set(path, count + 1)
    const script = await Bun.file(join(planned.site(folder, Site.New), path)).text()
    return new Response(skewed(list[count % list.length]!) + script, {
      headers: { "content-type": "text/javascript", "cache-control": "no-store" },
    })
  }
  const page = await KernelPage.open(run, {
    respond: (path) => (skews[path] ? respond(path) : undefined),
  })
  await page.boot({
    workers: 2,
    warm: 2,
    runners: 1,
    // The second Worker is there to the end, also when it has nothing to do for long.
    restMs: LIMIT_MS * chosen.length,
    host: { lanes: ["clock-lane"] },
  })
  for (const { name, work } of chosen)
    await page.test(name, async () => said(await work(new Clocks(page))), LIMIT_MS)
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
  run: clocks,
}
export default suite
