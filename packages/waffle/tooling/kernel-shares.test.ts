/**
 * Which parts of suites a command of the kernel's tests runs. It isn't beside `command.ts`, because that imports all suites, and
 * tests below `tests/` must not reach their code for pages. `ci-paths.test.ts` imports this file, so CI runs it.
 */
import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startOwned } from "../scripts/owned-command.ts"
import { TEST_HANG_CAP_MS } from "../scripts/test-unit.ts"
import { type Job, readCommand } from "../tests/kernel/runner/command.ts"
import { Engine, Kernel } from "../tests/kernel/runner/names.ts"
import { prepareSides, sitesOf } from "../tests/kernel/runner/prepare.ts"
import { Site } from "../tests/kernel/runner/sites.ts"
import { SECONDS_IN_CI, loadOf } from "../tests/kernel/runner/suite-seconds.ts"
import { SUITES } from "../tests/kernel/runner/suites.ts"

const active = new AbortController().signal
const jobsOf = (...args: readonly string[]): readonly Job[] => readCommand(args).jobs
const nameOf = ({ suite, engine, kernel, part }: Job): string =>
  [suite, engine, kernel, part].join(" ")
const known = Object.values(SECONDS_IN_CI)
/** What a suite counts for that nobody has timed. */
const AVERAGE = known.reduce((sum, one) => sum + one, 0) / known.length
const secondsOf = (jobs: readonly Job[]): number =>
  Array.from(new Set(jobs.map(({ suite, engine }) => loadOf(suite, engine))))
    .map((load) => SECONDS_IN_CI[load] ?? AVERAGE)
    .reduce((sum, one) => sum + one, 0)

test("each part of each suite is in one share", () => {
  for (const [suites, engines] of [
    ["change", "webkit,bun"],
    ["change", "chromium"],
    ["all", "browsers"],
    ["threads,terminals,late", "firefox"],
  ] as const)
    for (const count of [1, 2, 3]) {
      const shares = Array.from({ length: count }, (_, at) =>
        jobsOf(suites, engines, "--share", `${at + 1}/${count}`),
      )
      const name = `${suites} ${engines} ${count}`
      expect(shares.flat().map(nameOf).toSorted(), name).toEqual(
        jobsOf(suites, engines).map(nameOf).toSorted(),
      )
      for (const share of shares) expect(share, name).not.toEqual([])
    }
})

test("the two halves of what CI runs in WebKit and Bun take about as long", () => {
  const [one, other] = ["1/2", "2/2"].map((share) =>
    secondsOf(jobsOf("change", "webkit,bun", "--share", share)),
  ) as [number, number]
  expect(one).toBeGreaterThan(1000)
  expect(Math.abs(one - other) / (one + other)).toBeLessThan(0.05)
})

test("each time is that of a suite which runs there", () => {
  const runs = jobsOf("all", Object.values(Engine).join(","), Kernel.New)
  const loads = new Set(runs.map(({ suite, engine }) => loadOf(suite, engine)))
  expect(Object.keys(SECONDS_IN_CI).filter((load) => !loads.has(load))).toEqual([])
})

test("a share that there can't be is refused", () => {
  for (const share of ["0/2", "3/2", "1", "1/0", "half", "1/2/3", ""])
    expect(() => jobsOf("change", "bun", "--share", share), share).toThrow("not a share")
})

test("lanes uses the runner's late site even when the late suite is absent", () => {
  const lanes = jobsOf("lanes", Engine.Chromium)
  for (const part of ["first", "strangers"])
    expect(Array.from(sitesOf(lanes.filter((job) => job.part === part))), part).toEqual([Site.Late])
  const together = jobsOf("lanes,late", "chromium,firefox", "--times", "2")
  expect(sitesOf(together)).toEqual(new Set([Site.New, Site.Late]))
})

test("only browsers need sites and each kernel has its own", () => {
  expect(Array.from(sitesOf(jobsOf("programs", "bun,linux", "both")))).toEqual([])
  const jobs = jobsOf("programs", "chromium,bun", "both")
  expect(sitesOf(jobs)).toEqual(new Set([Site.New, Site.Today]))
})

test("the suites that share the late and core sites leave the build to the runner", () => {
  for (const suite of ["lanes", "late", "contract", "compare", "costs"])
    expect(SUITES[suite]!.build, suite).toBeUndefined()
  const jobs = jobsOf("compare,contract,costs", Engine.Chromium)
  expect(Array.from(sitesOf(jobs))).toEqual([Site.Core])
})

test("two successive browsers use one complete build of each speed comparison side", async () => {
  const { jobs, wanted } = readCommand([
    "speed",
    "chromium,firefox",
    "new",
    "before=one,two",
    "--side-by-side",
    "1",
  ])
  const built: string[] = []
  const sides = await prepareSides(jobs, wanted, "run", active, async (name, folder) => {
    built.push(folder)
    return { name, folder, site: Site.New, kernel: Kernel.New, isInRust: false }
  })
  expect(jobs.map(({ engine }) => engine)).toEqual([Engine.Chromium, Engine.Firefox])
  expect(built).toHaveLength(3)
  expect(new Set(built).size).toBe(3)
  for (const { suite } of jobs) {
    const group = sides.get(suite)!
    expect(group.map(({ name }) => name)).toEqual(["one", "two", "here"])
    expect(group.map(({ folder }) => folder)).toEqual(built)
  }
})

test("a failed checkout stops preparation before a browser can use a partial side", async () => {
  const jobs = jobsOf("lanes", "chromium,firefox")
  const fail = async (): Promise<never> => {
    throw new Error("checkout interrupted")
  }
  expect(await prepareSides(jobs, [], "run", active, fail)).toEqual(new Map())
  await expect(prepareSides(jobs, ["costs", "before=one"], "run", active, fail)).rejects.toThrow(
    "checkout interrupted",
  )
})

test.each([
  ["speed", ["before=here"]],
  ["speed", ["before=one,two", "after=two"]],
  ["lanes", ["costs", "before=here"]],
] as const)("refuse identical comparison sides for %s %j", async (suite, wanted) => {
  const jobs = jobsOf(suite, Engine.Chromium)
  const unexpected = async (): Promise<never> => {
    throw new Error("started a build")
  }
  await expect(prepareSides(jobs, wanted, "run", active, unexpected)).rejects.toThrow("different")
})

test("a failed comparison drains its sibling before removing the run folder", async () => {
  const folder = await mkdtemp(join(tmpdir(), "comparison-"))
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  let drained = false
  const build = async (name: string, at: string, signal: AbortSignal): Promise<never> => {
    if (name === "bad") {
      await started.promise
      throw new Error("bad checkout")
    }
    signal.addEventListener("abort", () => held.resolve(), { once: true })
    started.resolve()
    await held.promise
    await mkdir(at, { recursive: true })
    drained = true
    finished.resolve()
    throw new Error("stopped")
  }
  const jobs = jobsOf("speed", Engine.Chromium)
  try {
    await expect(prepareSides(jobs, ["before=bad"], folder, active, build)).rejects.toThrow(
      "bad checkout",
    )
    const drainedAtFailure = drained
    await rm(folder, { recursive: true })
    held.resolve()
    await finished.promise
    expect(existsSync(folder)).toBe(false)
    expect(drainedAtFailure).toBe(true)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test(
  "interrupting the runner stops a checkout during preparation",
  async () => {
    const bin = await mkdtemp(join(tmpdir(), "checkout-"))
    const git = join(bin, "git")
    const stopped = join(bin, "stopped")
    try {
      // Announce the interrupt only after the checkout can report its own termination.
      await Bun.write(
        git,
        `#!/bin/sh
trap 'echo stopped > "$STOPPED"; exit 1' TERM
tail -f /dev/null &
kill -INT "$RUNNER"
wait
`,
      )
      await chmod(git, 0o755)
      const runner = join(import.meta.dir, "../tests/kernel/run.ts")
      const command = ["sh", "-c", 'export RUNNER=$$; exec "$@"', "run", process.execPath, runner]
      const result = await startOwned(command.concat("speed", "chromium", "new", "before=held"), {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STOPPED: stopped },
        output: "pipe",
        timeoutMs: TEST_HANG_CAP_MS,
      }).result
      expect(result.stdout).toContain("Stopping: got SIGINT")
      expect(result).toMatchObject({ exitCode: 1, stopped: false })
      expect(existsSync(stopped)).toBe(true)
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  },
  TEST_HANG_CAP_MS * 2,
)
