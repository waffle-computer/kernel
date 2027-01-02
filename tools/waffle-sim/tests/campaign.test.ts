import { afterAll, expect, test } from "bun:test"
import fc from "fast-check"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { repeatProblems, runCampaign, type CampaignOptions } from "../campaign.ts"
import { prepareSubject, runSeed } from "../run.ts"
import { JobKind } from "../shard.ts"
import { shrinkFailure } from "../shrink.ts"
import type { Suite } from "../suite.ts"
import { describeDifference, parseTrace } from "../trace.ts"
import { runInWorker } from "../worker-process.ts"
import type { World } from "../world.ts"
import { refusals } from "./suites/refusals.ts"
import { tally } from "./suites/tally.ts"

const MAIN = join(import.meta.dir, "suites", "main.ts")
const SPLIT_ADD = "split-add"
/** What these two seeds do with the `stuck-add` mutant. */
const STUCK_SEED = 1n
const CAUGHT_SEED = 2n
const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
afterAll(() => rm(out, { recursive: true, force: true }))

function campaign(options: Partial<CampaignOptions> = {}) {
  const seeds = Array.from({ length: 20 }, (_, seed) => BigInt(seed))
  const defaults = { main: MAIN, suite: tally as Suite, seeds, jobs: 1, out, requireCoverage: true }
  return runCampaign({ ...defaults, ...options })
}

test("three fresh processes and any number of shares give the same bytes", async () => {
  const [once, again, shared] = await Promise.all([campaign(), campaign(), campaign({ jobs: 3 })])
  expect(once.problems).toEqual([])
  expect(again.runs).toEqual(once.runs)
  expect(shared.runs).toEqual(once.runs)
  expect(new Set([once.hash, again.hash, shared.hash]).size).toBe(1)
})

test("one process can take more seeds than an argument has room for", async () => {
  const seeds = Array.from({ length: 7_000 }, (_, seed) => BigInt(seed))
  const report = await campaign({ seeds, requireCoverage: false })
  expect(report.problems).toEqual([])
  expect(report.runs).toHaveLength(seeds.length)
})

test("errors that a program writes down or sends are the same in each process", async () => {
  const once = () => campaign({ suite: refusals as Suite, seeds: [1n] })
  const [first, second] = await Promise.all([once(), once()])
  expect(first.problems).toEqual([])
  expect(second.problems).toEqual([])
  expect(second.runs).toEqual(first.runs)
})

test("a seed's trace does not depend on the seeds before it", async () => {
  const [alone, last] = await Promise.all([
    campaign({ seeds: [19n], requireCoverage: false }),
    campaign({ seeds: [3n, 7n, 19n] }),
  ])
  expect(last.runs.at(-1)).toEqual(alone.runs[0]!)
})

test("a process sends the trace of a run that has another hash than expected, and of no other", async () => {
  const subject = await prepareSubject(tally as Suite)
  const [first, second] = [await runSeed(subject, 0n), await runSeed(subject, 1n)]
  const { runs, problem } = await runInWorker(MAIN, {
    kind: JobKind.SEEDS,
    suite: tally.name,
    mutant: undefined,
    seeds: ["0", "1"],
    out,
    maxShrinkRuns: 0,
    expected: ["another", second.hash],
  })
  expect(problem).toBeUndefined()
  expect(runs.map(({ lines }) => lines)).toEqual([first.lines, undefined])
})

test("the difference of two runs is told with what led to it and how both ended", () => {
  const lines = Array.from({ length: 200 }, (_, line) => `line ${line + 1}`)
  const here = { hash: "aa", lines }
  const elsewhere = { hash: "bb", lines: lines.with(59, "another").with(160, "one more") }
  const told = ["line 60 is the first that differs", "the same in both, before it:"].concat(
    lines.slice(19, 59),
    "here, hash aa, 200 lines:",
    lines.slice(59, 160),
    "how it ended here: line 200",
    "elsewhere, hash bb, 200 lines:",
    "another",
    lines.slice(60, 160),
    "how it ended elsewhere: line 200",
  )
  expect(describeDifference(here, elsewhere).split("\n")).toEqual(told)
})

test("a run that is the beginning of another one differs where it ends", () => {
  const [short, long] = [
    { hash: "aa", lines: ["one"] },
    { hash: "bb", lines: ["one", "two"] },
  ]
  const missing = ["here, hash aa, 1 lines:", "how it ended here: one"]
  expect(describeDifference(short, long)).toContain(missing.join("\n"))
  const added = ["here, hash bb, 2 lines:", "two", "how it ended here: two"]
  expect(describeDifference(long, short)).toContain(added.join("\n"))
  expect(describeDifference(short, long)).toStartWith("line 2 is")
  expect(describeDifference(long, short)).toStartWith("line 2 is")
})

test("a planted defect is found by name and shrunk to its smallest case", async () => {
  const report = await campaign({ mutant: SPLIT_ADD, jobs: 2 })
  expect(report.problems).toEqual([])
  expect(report.failures.map(({ violation }) => violation.property)).toEqual(["tally.sum"])
  const [failure] = report.failures
  const smallest = parseTrace(await Bun.file(failure!.minimized).text())
  expect(smallest.subject.input).toEqual({ amounts: [1, 0] })
  expect(smallest.picks.filter(([, , choice]) => choice > 0)).toEqual([])
})

test("every smaller case that is tried is reported, so a long search is no hang", async () => {
  const subject = await prepareSubject(tally as Suite, SPLIT_ADD)
  const failure = await runSeed(subject, 1n)
  let reported = 0
  const { runs } = await shrinkFailure(subject, 1n, failure, () => (reported += 1))
  expect(runs).toBeGreaterThan(1)
  expect(reported).toBe(runs)
})

/** Fails only while the schedule is as uneven as a seed makes it, and picks very often. */
const restless: Suite<null> = {
  name: "restless",
  input: fc.constant(null),
  always: ["restless.even"],
  sometimes: [],
  delays: [0],
  mutants: [],
  prepare: () =>
    Promise.resolve({
      fingerprint: "restless",
      async run(world: World) {
        const picks = Array.from({ length: 6_000 }, () => world.pick("restless", 2))
        const isEven = picks.reduce((sum, pick) => sum + pick, 0) < 2_000
        world.always("restless.even", isEven, "too many picks were uneven")
      },
    }),
}

test("a search ends with its last try, however many smaller cases are left", async () => {
  const subject = await prepareSubject(restless as Suite)
  const failure = await runSeed(subject, 1n)
  expect(failure.violation?.property).toBe("restless.even")
  const { runs } = await shrinkFailure(subject, 1n, failure, () => {}, 3)
  expect(runs).toBeLessThanOrEqual(3)
})

test("a trace of another run or another build does not replay in a fresh process", async () => {
  const report = await campaign({ mutant: SPLIT_ADD, seeds: [1n], requireCoverage: false })
  const { minimized } = report.failures[0]!
  const text = await Bun.file(minimized).text()
  const traces = {
    [minimized]: text,
    [join(out, "changed-event.jsonl")]: text.replace('"at":0', '"at":1'),
    [join(out, "changed-build.jsonl")]: text.replace(/"build":"[^"]*/, '"build":"another'),
  }
  const replays = Object.entries(traces).map(async ([path, lines]) => {
    await Bun.write(path, lines)
    return (await runInWorker(MAIN, { kind: JobKind.REPLAY, path })).problem
  })
  expect(await Promise.all(replays)).toEqual([
    undefined,
    expect.stringMatching(/^ReplayDivergence: Line 2 was/),
    expect.stringMatching(/^ReplayDivergence: Line 1 was .*"build":"another"/),
  ])
})

test("a failure with a stack in its error replays in a fresh process", async () => {
  const report = await campaign({ mutant: "stack-in-error", seeds: [1n], requireCoverage: false })
  const { violation, trace, minimized } = report.failures[0]!
  expect(violation.cause).toBe("scenario: Error: no memory")
  expect(violation.detail).toMatch(/^during event \d+\nError$/)
  const replays = [trace, minimized].map((path) =>
    runInWorker(MAIN, { kind: JobKind.REPLAY, path }),
  )
  expect((await Promise.all(replays)).map(({ problem }) => problem)).toEqual([undefined, undefined])
})

test("a campaign fails when nothing catches the mutant", async () => {
  const report = await campaign({ mutant: SPLIT_ADD, seeds: [0n] })
  expect(report.problems).toEqual(["tally.sum did not catch the mutant"])
})

test("a campaign fails for a check that never ran and a state it never reached", async () => {
  const always = tally.always.concat("tally.unchecked")
  const sometimes = tally.sometimes.concat("tally.unreached")
  const report = await campaign({ suite: { ...tally, always, sometimes } as Suite, jobs: 2 })
  expect(report.problems).toEqual([
    "tally.unchecked was never checked",
    "tally.unreached was never reached",
  ])
})

test("a seed without a verdict fails a campaign whose other seeds catch the mutant", async () => {
  const report = await campaign({ mutant: "stuck-add", seeds: [CAUGHT_SEED, STUCK_SEED] })
  expect(report.failures.map(({ violation }) => violation.property)).toEqual(["tally.sum"])
  expect(report.problems).toEqual(["seed 0x0000000000000001 was still going after 50000 events"])
})

test("a campaign fails when a share does not finish, and names the seed", async () => {
  const report = await campaign({ mutant: "endless-add", seeds: [1n], stallMs: 1_500 })
  expect(report.problems[0]).toContain("during seed 0x0000000000000001, so the process was stopped")
  expect(report.failures).toEqual([])
})

test("a campaign names the seed when the simulator itself fails", async () => {
  const main = Bun.fileURLToPath(import.meta.resolve("./suites/bad-input.ts"))
  const report = await campaign({ main, seeds: [1n, 2n], requireCoverage: false })
  expect(report.runs).toEqual([])
  expect(report.problems[0]).toStartWith(
    "share 1 of 1: during seed 0x0000000000000001: Error: the simulator cannot make this input",
  )
})

test("a campaign fails when a process ends badly after its last report", async () => {
  const main = join(import.meta.dir, "suites", "bad-exit.ts")
  const report = await campaign({ main, seeds: [1n, 2n], requireCoverage: false })
  expect(report.runs).toHaveLength(2)
  expect(report.problems).toEqual(["share 1 of 1: the process ended with 3 after its last report"])
})

test("a planted defect proves nothing when the process that repeats it ends badly", async () => {
  const main = Bun.fileURLToPath(import.meta.resolve("./suites/bad-replay.ts"))
  const report = await campaign({ main, mutant: SPLIT_ADD, seeds: [1n], requireCoverage: false })
  expect(report.failures.map(({ violation }) => violation.property)).toEqual(["tally.sum"])
  const { minimized } = report.failures[0]!
  const problem = `${minimized} does not replay: the process ended with 3 after its last report`
  expect(report.unfinished).toEqual([problem])
  expect(report.problems).toEqual([problem])
})

test("whoever stops a campaign also stops its processes", async () => {
  const main = join(import.meta.dir, "suites", "idle.ts")
  const command = Bun.spawn([process.execPath, main, "--seed", "1"], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  // The process of the seed writes to the same pipe, which ends only when nobody has it any more.
  const output = command.stdout.getReader()
  expect(new TextDecoder().decode((await output.read()).value)).toBe("begun\n")
  command.kill("SIGTERM")
  expect((await output.read()).done).toBe(true)
  expect(await command.exited).toBe(1)
})

test("a repeat confirms nothing when its traces differ or its process ends badly", async () => {
  const seeds = [1n, 2n]
  const main = join(import.meta.dir, "suites", "bad-exit.ts")
  const [all, repeated] = await Promise.all([
    campaign({ seeds, requireCoverage: false }),
    campaign({ main, seeds: seeds.slice(1), requireCoverage: false }),
  ])
  const badExit = "share 1 of 1: the process ended with 3 after its last report"
  expect(repeated.runs).toEqual(all.runs.slice(1))
  expect(repeatProblems(all, all)).toEqual([])
  expect(repeatProblems(all, repeated)).toEqual([badExit])
  const [first, last] = all.runs
  const changed = { ...all, runs: [first!, { ...last!, hash: "another" }] }
  expect(repeatProblems(all, changed)).toEqual([
    "seed 0x0000000000000002 gave another trace the second time",
  ])
})
