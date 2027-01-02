/** Who runs first when several programs of one Worker could go on. */
import "./sleep-clock.ts"
import { afterAll, beforeAll, expect, spyOn } from "bun:test"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { computedMs } from "../computed.ts"
import { sh } from "./driver.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { ProcState, P, Signal } from "../../../kernel/tables/layout.ts"
import { NAP_MS, putNap } from "./nap.ts"
import { computes } from "./threaded.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"

const HANG_MS = 60_000
/** So long that no command here needs a whole one. */
const SLICE_MS = 200
/** The job first runs in the shell's place. When that takes longer than a turn, the shell and the job are both due in the next one. */
const LENT_SLICE_MS = SLICE_MS * 1.25
const ENDLESS = "(while :; do :; done) &"
const KILLED = 137
/** Of the time that a process has run. */
const UNITS_PER_MS = 100

const clock = spyOn(performance, "now")
beforeAll(() => void clock.mockImplementation(computedMs))
afterAll(() => clock.mockRestore())

/** How long each background program has run, whenever the script writes something. */
async function jobTimes(
  host: SuspendHost,
  script: string,
  onWrite: () => void = () => {},
  ends = 0,
): Promise<number[]> {
  const { kernel } = host
  const times: number[] = []
  const stdout = (): void => {
    onWrite()
    for (let slot = 0; slot < kernel.at.processes; slot++) {
      if (kernel.proc(slot, P.State) !== ProcState.Running) continue
      // These shells have no terminal. A background job inherits ignored SIGINT, including its threads.
      const home = kernel.proc(slot, P.Home)
      if (kernel.proc(home, P.Terminal)) throw new Error("unexpected controlling terminal")
      if (kernel.proc(home, P.Ignored) & (1 << Signal.INT)) times.push(kernel.proc(slot, P.Cpu))
    }
  }
  const { status } = await sh(host, script, { stdout, atOnce: true })
  expect(status).toBe(ends)
  return times
}

for (const [what, command] of [
  ["one command", "clear >o"],
  ["a pipeline", "echo a | cat | cat >o"],
  ["a subshell", "(clear) >o"],
  ["$(…)", "o=$(clear)"],
] as const) {
  testReleased(
    `${what} beside a job that computes is through before the job has its next turn`,
    async () => {
      const host = await bootReleased({
        spread: Spread.BUSY,
        sliceMs: SLICE_MS,
        lentSliceMs: LENT_SLICE_MS,
      })
      const times = await jobTimes(
        host,
        `${command}; ${ENDLESS} echo; ${command}; echo; kill $!; wait $! || :`,
      )
      expect(times).toHaveLength(2)
      expect(times[1]).toBe(times[0]!)
    },
  )
}
testReleased("a job that computes has its turns although others never stop", async () => {
  const host = await bootReleased({ spread: Spread.BUSY, sliceMs: 1 })
  const [before, after] = await jobTimes(
    host,
    `${ENDLESS} echo; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo; kill $!; wait $! || :`,
  )
  expect(after).toBeGreaterThan(before!)
})
/** Many more than one turn of the Worker has room for. */
const CROWD = 30
const [FEW, THREADED] = [4, 10]
/** How many of them go on in one turn of the Worker. */
const GROUP = 4
/** One checkpoint takes so long here, so a slice of 1 ms is this many of them. */
const CHECKPOINTS_EACH = 16
/**
 * Only what programs compute lets the time go by, by the same step at each checkpoint. A pause of the engine in the middle of
 * a slice can take longer than all slices of a program, and by this clock it takes no time. `run` gets how often each program
 * has given way.
 */
async function byCheckpoints(
  host: SuspendHost,
  run: (gaveWay: Map<number, number>) => Promise<void>,
): Promise<void> {
  const { tick, wait } = host
  const gaveWay = new Map<number, number>()
  let now = Math.ceil(performance.now())
  clock.mockImplementation(() => now)
  host.tick = (p) => {
    now += 1 / CHECKPOINTS_EACH
    return tick.call(host, p)
  }
  host.wait = (p) => {
    if (p.yielding) gaveWay.set(p.slot, (gaveWay.get(p.slot) ?? 0) + 1)
    return wait.call(host, p)
  }
  try {
    await run(gaveWay)
  } finally {
    host.tick = tick
    host.wait = wait
    clock.mockImplementation(computedMs)
  }
}
for (const [what, jobs, count] of [
  ["", ENDLESS.repeat(CROWD), CROWD],
  [
    ", also those with threads",
    `${"/work/threads & ".repeat(THREADED)}${ENDLESS.repeat(FEW)}`,
    2 * THREADED + FEW,
  ],
] as const) {
  testReleased(
    `many programs compute in one Worker, and all of them get on${what}`,
    async () => {
      const turns: number[] = []
      const askTurn = (turn: () => void): void =>
        void setImmediate(() => {
          turns.push(performance.now())
          turn()
        })
      const host = await bootReleased({ spread: Spread.NONE, sliceMs: 1, askTurn })
      const { root } = await sceneOf(host)
      root.mkdir("/work")
      root.put("/work/threads", computes(), 0o755)
      const loop = "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo;"
      await byCheckpoints(host, async (gaveWay) => {
        let shares: number[] = []
        const onWrite = (): void => {
          shares = Array.from(gaveWay.values())
          gaveWay.clear()
        }
        // The first loop lasts until all of them have begun. The shell computes beside them.
        const times = await jobTimes(host, `${jobs} ${loop} ${loop} kill -9 0`, onWrite, KILLED)
        expect(times).toHaveLength(2 * count)
        expect(shares).toHaveLength(count + 1)
        const [least, most] = [Math.min(...shares), Math.max(...shares)]
        expect(least).toBeGreaterThan(CROWD)
        // All stand in one line. Those of one group may come back in another order, so in each round one passes three others at most.
        expect(most).toBeLessThanOrEqual(least * (1 + (GROUP - 1) / shares.length) + 1)
        // And their slices are about as long.
        const ran = times.slice(count).map((time, i) => time - times[i]!)
        expect(Math.max(...ran)).toBeLessThan(2 * Math.min(...ran))
      })
      // Messages come between two turns. They need not wait until everybody has had a slice.
      const long = turns.slice(1).filter((at, i) => at - turns[i]! > CROWD / 2)
      expect(long.length).toBeLessThan(turns.length / 4)
    },
    HANG_MS,
  )
}
/** Commands that each of the loops starts, and how long all others together may compute for each. */
const [COMMANDS_EACH, MOST_MS] = [100, 25]
/**
 * Five times as long as usual. On a slow computer a command takes longer, and with short slices it would need more of them.
 * Then the others would compute more for each, although nothing is wrong.
 */
const LONG_SLICES = { sliceMs: 20, sharedSliceMs: 5, lentSliceMs: 5, wakeSliceMs: 2.5 }
for (const [what, loops] of [
  ["one loop", 1],
  ["six loops", 6],
] as const) {
  testReleased(
    `${what} of short commands need not wait for a crowd that computes`,
    async () => {
      const host = await bootReleased({ spread: Spread.NONE, ...LONG_SLICES })
      const loop = (rounds: number, command: string): string =>
        `i=0; while [ $i -lt ${rounds} ]; do ${command}i=$((i+1)); done`
      const each = `(${loop(COMMANDS_EACH, "/usr/bin/echo >o; ")}) & all="$all $!";`
      // The first loop lasts until everybody in the crowd has used up a slice.
      const times = await jobTimes(
        host,
        `/usr/bin/echo >o; ${ENDLESS.repeat(CROWD)} ${loop(20_000, "")}; echo; ${each.repeat(loops)} wait $all; echo; kill -9 0`,
        () => {},
        KILLED,
      )
      expect(times).toHaveLength(2 * CROWD)
      const sum = (all: readonly number[]): number => all.reduce((before, time) => before + time)
      const passed = sum(times.slice(CROWD)) - sum(times.slice(0, CROWD))
      expect(passed / UNITS_PER_MS / COMMANDS_EACH).toBeLessThan(MOST_MS)
    },
    HANG_MS,
  )
}
testReleased(
  "programs that compute side by side have not run for longer than their Worker",
  async () => {
    const host = await bootReleased({ spread: Spread.NONE, sliceMs: 1 })
    const { kernel } = host
    const from = performance.now()
    let ran = 0
    const stdout = (): void => {
      for (let slot = 0; slot < kernel.at.processes; slot++)
        if (kernel.proc(slot, P.State) === ProcState.Running)
          ran += kernel.proc(slot, P.Cpu) + kernel.proc(slot, P.CpuChildren)
    }
    const count = "(i=0; while [ $i -lt 40000 ]; do i=$((i+1)); done) &"
    await sh(host, `${count} ${count} ${count} wait; echo`, { stdout, atOnce: true })
    const passed = performance.now() - from
    expect(ran / UNITS_PER_MS).toBeLessThan(passed)
    // Nor is most of their time lost.
    expect(ran / UNITS_PER_MS).toBeGreaterThan(passed / 2)
  },
  HANG_MS,
)

/** Its first turn is a whole one, so that it computes from then on. */
const COMPUTING = `${ENDLESS} nap;`
const PAUSES = 5
testReleased(
  "a job that computes gives way when a program has slept long enough",
  async () => {
    const host = await bootReleased({ spread: Spread.NONE, sliceMs: SLICE_MS })
    await putNap(host)
    const pauses = "nap; echo; ".repeat(PAUSES)
    const times = await jobTimes(host, `${COMPUTING} echo; ${pauses} kill $!; wait $! || :`)
    const between = times.slice(1).map((time, at) => time - times[at]!)
    expect(between).toHaveLength(PAUSES)
    // A whole turn each time would be more.
    expect(Math.max(...between) / UNITS_PER_MS).toBeLessThan(SLICE_MS * 0.75)
  },
  HANG_MS,
)
/** In WebKit no timer fires while turns follow each other. */
const LATE_MS = 1000
testReleased(
  "a program that has slept long enough goes on although its timer is late",
  async () => {
    const host = await bootReleased({ spread: Spread.NONE, sliceMs: SLICE_MS })
    await putNap(host)
    const real = globalThis.setTimeout
    const late = spyOn(globalThis, "setTimeout")
    late.mockImplementation(((call: () => void, ms = 0) =>
      real(call, ms > NAP_MS / 2 ? ms + LATE_MS : ms)) as typeof setTimeout)
    try {
      const [before, after] = await jobTimes(
        host,
        `${COMPUTING} echo; nap; echo; kill $!; wait $! || :`,
      )
      expect((after! - before!) / UNITS_PER_MS).toBeLessThan(SLICE_MS * 0.75)
    } finally {
      late.mockRestore()
    }
  },
  HANG_MS,
)
testReleased(
  "a job that computes leaves most of the time to programs that do not",
  async () => {
    // Long enough for every command here.
    const host = await bootReleased({
      spread: Spread.NONE,
      sliceMs: SLICE_MS / 4,
      lentSliceMs: LENT_SLICE_MS / 4,
    })
    await putNap(host)
    // On a fast computer too, so many commands take longer than several turns.
    const loop = "i=0; while [ $i -lt 2000 ]; do echo a | cat >o; i=$((i+1)); done"
    const from: number[] = []
    const [before, after] = await jobTimes(
      host,
      `${COMPUTING} echo; ${loop}; echo; kill $!; wait $! || :`,
      () => void from.push(performance.now()),
    )
    const all = from[1]! - from[0]!
    expect((after! - before!) / UNITS_PER_MS).toBeLessThan(all / 4)
  },
  HANG_MS,
)
testReleased(
  "a program within its first turn is not stopped for one that slept",
  async () => {
    const host = await bootReleased({ spread: Spread.NONE, sliceMs: Infinity })
    await putNap(host)
    // The kernel's clock counts only what is computed here, and by that the sleep is over in the middle of the loop. A timer
    // counts real time. On a busy computer it could come before the loop has begun, so it waits until the loop is over.
    const late: (() => void)[] = []
    const said: { text: string; ms: number }[] = []
    const real = globalThis.setTimeout
    const timers = spyOn(globalThis, "setTimeout")
    timers.mockImplementation(((call: () => void, ms = 0) =>
      said.length === 1 && ms > NAP_MS / 2 ? late.push(call) : real(call, ms)) as typeof setTimeout)
    const stdout = (bytes: Uint8Array): void => {
      said.push({ text: new TextDecoder().decode(bytes), ms: performance.now() })
      for (const call of late.splice(0)) real(call, 0)
    }
    try {
      // The first nap brings the program.
      const script =
        "nap; echo begins; (nap; echo slept) & i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; echo through; wait"
      await sh(host, script, { stdout, atOnce: true })
    } finally {
      timers.mockRestore()
    }
    expect(said.map(({ text }) => text)).toEqual(["begins\n", "through\n", "slept\n"])
    expect(said[1]!.ms - said[0]!.ms).toBeGreaterThan(NAP_MS)
  },
  HANG_MS,
)
testReleased(
  "a stopped program whose sleep is over takes no turn from others",
  async () => {
    const sliceMs = SLICE_MS / 4
    const host = await bootReleased({ spread: Spread.NONE, sliceMs })
    await putNap(host)
    const at: { ms: number; turns: number }[] = []
    const stdout = (): void => void at.push({ ms: performance.now(), turns: host.counters.turns })
    const loop = "i=0; while [ $i -lt 250000 ]; do i=$((i+1)); done"
    // The first nap brings the program, so that the second sleeps when it is stopped. The first loop lasts longer than that
    // sleep, and after it the shell has used up a turn.
    const { status } = await sh(
      host,
      `nap; nap & kill -STOP $!; ${loop}; echo; ${loop}; echo; kill -KILL $!`,
      { stdout, atOnce: true },
    )
    expect(status).toBe(0)
    const [from, to] = at
    // With turns of 1 ms it would be about as many as milliseconds.
    expect(to!.turns - from!.turns).toBeLessThan((to!.ms - from!.ms) / 10)
  },
  HANG_MS,
)
/**
 * How many turns come between the two writes of a script that ends itself. A Worker looks a program up in the first turn that this
 * program gets, and can use up all of it. No time passes here until the first write, so the shell goes on with a whole turn.
 */
async function turnsBetween(host: SuspendHost, script: string): Promise<number> {
  const at: number[] = []
  const stopped = performance.now()
  let ahead = 0
  clock.mockImplementation(() => (at.length === 0 ? stopped : computedMs() - ahead))
  const stdout = (): void => {
    if (at.length === 0) ahead = computedMs() - stopped
    at.push(host.counters.turns)
  }
  try {
    const { status } = await sh(host, script, { stdout, atOnce: true })
    expect(status).toBe(KILLED)
  } finally {
    clock.mockImplementation(computedMs)
  }
  expect(at).toHaveLength(2)
  return at[1]! - at[0]!
}
const COMMANDS = "(while :; do /usr/bin/echo x >/dev/null; done) &"
const ROUNDS = 5
for (const [what, loops, most] of [
  ["one loop", COMMANDS, 4],
  ["two loops", `${COMMANDS} ${COMMANDS}`, 8],
] as const) {
  testReleased(
    `${what} of short commands in the background leaves the shell its turns`,
    async () => {
      const turns: number[] = []
      for (let round = 0; round < ROUNDS; round++) {
        // Such a loop never waits. Here it never uses up a slice in the shell's place either.
        const host = await bootReleased({
          spread: Spread.BUSY,
          sliceMs: 1,
          lentSliceMs: Infinity,
        })
        // Loading a program for the first time is a wait.
        await sh(host, "/usr/bin/echo x")
        turns.push(await turnsBetween(host, `echo; ${loops} echo; kill -9 0`))
      }
      // Now and then something in the engine lets the shell go on, so one round says little.
      const usual = turns.toSorted((a, b) => a - b)[ROUNDS >> 1]
      expect(usual).toBeLessThanOrEqual(most)
    },
    HANG_MS,
  )
}
