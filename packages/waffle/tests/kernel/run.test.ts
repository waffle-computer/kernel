/** The runner itself: what it says about cases that go wrong, and that nothing of a run is left, however it ends. */
import { afterAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises"
import { join } from "node:path"
import { scratchTemplate, SUPERVISED_TMPDIR_LAYOUT } from "../../testing/browser-tmpdir.ts"
import { processesOf } from "./runner/folder.ts"
import { type JobResult, PartProgress } from "./runner/report.ts"
import { CLOSE_FAILED, LAST_WORD, LEFT_OPEN } from "./suites/runner-check.ts"

const HANG_MS = 60_000
const LOOK_MS = 50
const HOUR_MS = 3_600_000
const root = await mkdtemp(
  scratchTemplate("wt-", { layout: `/wk-XXXXXX${SUPERVISED_TMPDIR_LAYOUT}` }),
)
afterAll(() => rm(root, { recursive: true, force: true }))

const start = (...args: readonly string[]) =>
  Bun.spawn([process.execPath, join(import.meta.dir, "run.ts"), "runner-check", "bun", ...args], {
    env: { ...process.env, STORAGE_SCRATCH_ROOT: root },
    stdout: "pipe",
    stderr: "inherit",
  })
test.each([
  ["programs", "browsers", "sockets/timeouts"],
  ["core-scripts,contract,written,on-linux", "bun,linux", "no such case here"],
])("an unknown case in %s stops before the build", async (suite, engines, word) => {
  const json = join(root, "none.json")
  const script = join(import.meta.dir, "run.ts")
  const args = [process.execPath, script, suite, engines, "new", word, "--json", json]
  // The script is a file. Any attempt to create the build folder under it would fail.
  const child = Bun.spawnSync(args, {
    env: { ...process.env, STORAGE_SCRATCH_ROOT: script },
    timeout: HANG_MS,
  })
  expect(child.exitCode, child.stderr.toString()).toBe(1)
  expect(child.stdout.toString().trim()).toBe("No case has such a name")
  expect(await Bun.file(json).json()).toEqual([])
  await rm(json)
  await expectClean()
})

/** Starts cases of which the last never ends, and answers once that one hangs, and not the one of an earlier run. */
async function hangingIn(cases: readonly string[], ...args: readonly string[]) {
  const before = await readdir(root)
  const child = start(...cases, ...args)
  await until(async () => {
    const own = (await readdir(root)).find((name) => !before.includes(name))
    return own !== undefined && (await processesOf(join(root, own, LEFT_OPEN))).length > 0
  })
  return child
}
const hanging = (...args: readonly string[]) => hangingIn(["never ends"], ...args)
const sleepers = (): Promise<number[]> => processesOf(join(root, "wk-"))
async function until(isTrue: () => Promise<boolean>): Promise<void> {
  const end = performance.now() + HANG_MS
  while (!(await isTrue())) {
    if (performance.now() > end) throw new Error("it takes too long")
    await Bun.sleep(LOOK_MS)
  }
}
async function expectClean(): Promise<void> {
  expect(await readdir(root)).toEqual([])
  expect(await sleepers()).toEqual([])
}

test("progress counts all parts and leaves 30 seconds between updates", () => {
  const progress = new PartProgress()
  expect(progress.complete(0, 5)).toBe("Finished 1 of 5")
  expect(progress.complete(29_999, 5)).toBeUndefined()
  expect(progress.complete(30_000, 5)).toBe("Finished 3 of 5")
  expect(progress.complete(30_000, 5)).toBeUndefined()
  expect(progress.complete(60_000, 5)).toBe("Finished 5 of 5")
})

test(
  "it says what was right, wrong and known, and goes on after a case that ends its process",
  async () => {
    const json = join(root, "out.json")
    const wanted = ["right", "wrong", "known", "no more", "ends its", "goes on"]
    const child = start(...wanted, "--json", json)
    const text = await new Response(child.stdout).text()
    expect(await child.exited).toBe(1)
    const results = (await Bun.file(json).json()) as JobResult[]
    await rm(json)
    const wrong = results.filter(({ problem }) => problem).map(({ name }) => name)
    expect(results.map(({ name }) => name).toSorted()).toEqual([
      "ends its process",
      "fails no more",
      "goes on after that",
      "known to fail",
      "right",
      "wrong",
    ])
    expect(wrong.toSorted()).toEqual(["ends its process", "known to fail", "wrong"])
    expect(text.split("Finished 1 of 1")).toHaveLength(2)
    expect(text).not.toContain("Finished 2 of 1")
    expect(text).toContain("expected 1, got 2")
    expect(text).toContain("fails no more")
    await expectClean()
  },
  HANG_MS,
)

test(
  "only right cases end with 0",
  async () => {
    const child = start("goes on")
    expect(await child.exited).toBe(0)
    await expectClean()
  },
  HANG_MS,
)

const AT_LAST = "only slow by now"
test(
  "a case that is known to fail and only slow by now is cut off with --known-seconds, and named",
  async () => {
    const child = start(AT_LAST, "known to fail", "--known-seconds", "0.2")
    const text = await new Response(child.stdout).text()
    expect(text).toContain(`1 of those known to fail cut off by --known-seconds:\n    ${AT_LAST}\n`)
    expect(await child.exited).toBe(0)
    await expectClean()
  },
  HANG_MS,
)
test(
  "without --known-seconds the same case is reported as right",
  async () => {
    const child = start(AT_LAST)
    const text = await new Response(child.stdout).text()
    expect(text).toContain(`RIGHT NOW  ${AT_LAST}`)
    expect(text).not.toContain("cut off")
    expect(await child.exited).toBe(1)
    await expectClean()
  },
  HANG_MS,
)

const MISUSE = "lock misused: 1 gives the lock back, and 2 has it"
const MISUSES = [
  { when: "in a case that is wrong anyway", wanted: ["two faults"], says: "expected 3, got 4" },
  {
    when: "that is the answer of a case that is known to fail",
    wanted: ["answers a misuse"],
    says: "Error: page error: ",
  },
  {
    when: "in a case that ends its process",
    wanted: ["ends after a misuse"],
    says: 'in "ends after a misuse": ',
  },
  {
    when: "before the first case",
    wanted: ["begins after a misuse"],
    says: "before the first case: ",
  },
  {
    when: "between two cases",
    wanted: ["goes on", "begins after a misuse"],
    says: 'after "goes on after that": ',
  },
  {
    when: "after the last case",
    wanted: ["misuse at the end"],
    says: 'after "misuse at the end": ',
  },
]
for (const { when, wanted, says } of MISUSES)
  test(
    `a misuse of the lock ${when} is shown, and the run is wrong`,
    async () => {
      const child = start(...wanted)
      const text = await new Response(child.stdout).text()
      expect(text).toContain(MISUSE)
      expect(text).toContain(says)
      expect(await child.exited).toBe(1)
      await expectClean()
    },
    HANG_MS,
  )

const STOPS = [
  { by: "a signal", args: [], signal: "SIGTERM" },
  { by: "the time", args: ["--minutes", "0.1"], signal: undefined },
] as const
for (const { by, args, signal } of STOPS)
  test(
    `a run that is stopped by ${by} shows every failure and every misuse of the lock until then`,
    async () => {
      const cases = ["wrong", "two faults", "begins after a misuse", "hangs after a misuse"]
      const child = await hangingIn(cases, ...args)
      if (signal) child.kill(signal)
      const text = await new Response(child.stdout).text()
      expect(await child.exited).toBe(1)
      expect(text).toContain("expected 1, got 2")
      expect(text).toContain("expected 3, got 4")
      expect(text).toContain(`after "two faults": page error: ${MISUSE}`)
      expect(text).toContain(`in "hangs after a misuse": page error: ${MISUSE}`)
      expect(text).toContain("INTERRUPTED  hangs after a misuse")
      // When the time is over, logs stay until then.
      expect(await start("right").exited).toBe(0)
      await expectClean()
    },
    HANG_MS,
  )

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  test(
    `nothing is left after ${signal}`,
    async () => {
      const child = await hanging()
      child.kill(signal)
      expect(await child.exited).toBe(1)
      await expectClean()
    },
    HANG_MS,
  )

/** Runs these cases until the time is over. Only logs stay then, all of them are named, and the next run removes them. */
async function untilTimeIsOver(...args: readonly string[]) {
  const json = join(root, "out.json")
  const child = start(...args, "--minutes", "0.1", "--json", json)
  const text = await new Response(child.stdout).text()
  expect(await child.exited).toBe(1)
  expect(text).toContain("Stopping: the time is over")
  const results = (await Bun.file(json).json()) as JobResult[]
  await rm(json)
  expect(await sleepers()).toEqual([])
  const [left = "nothing", ...others] = await readdir(root)
  expect(others).toEqual([])
  const files = await readdir(join(root, left))
  const logs = files.filter((file) => file.startsWith("part-"))
  expect(files).toHaveLength(logs.length + 1)
  for (const file of logs) expect(text).toContain(join(root, left, file))
  expect(await start("right").exited).toBe(0)
  await expectClean()
  return { text, results, logs: logs.filter((file) => file.endsWith(".jsonl")).toSorted() }
}
const BOTH = ["--times", "2", "--side-by-side", "2"]
const IN_BUN = "runner-check in bun, new kernel"
test.each(["never ends", "fails when it is stopped"])(
  "when the time is over, a case under way that %s is named as interrupted, and what was right before counts",
  async (name) => {
    const { text, results, logs } = await untilTimeIsOver("goes on", name, ...BOTH)
    expect(results.map((one) => [one.name, one.isInterrupted])).toEqual([
      ["goes on after that", undefined],
      ["goes on after that", undefined],
      [name, true],
      [name, true],
    ])
    for (const { problem } of results.slice(2)) {
      expect(problem).toStartWith("the time is over")
      expect(problem).toEndWith(LAST_WORD)
    }
    expect(text.split(`INTERRUPTED  ${name} — ${IN_BUN}`)).toHaveLength(3)
    expect(text).toContain(`INTERRUPTED  ${IN_BUN}: 2 of 2 right, 2 interrupted`)
    expect(text).not.toContain("WRONG")
    expect(logs).toEqual(["part-0.jsonl", "part-1.jsonl"])
  },
  HANG_MS,
)

const FAILURES = [
  {
    what: "a failure before that in the same part",
    args: ["wrong", "never ends"],
    failed: ["wrong", "expected 1, got 2"],
    interrupted: ["never ends"],
    kept: ["part-0.jsonl"],
  },
  {
    what: "a failure in a part that has ended",
    args: ["fails in one part", ...BOTH],
    failed: ["fails in one part and hangs in another", "expected 5, got 6"],
    interrupted: ["fails in one part and hangs in another"],
    kept: ["part-0.jsonl", "part-1.jsonl"],
  },
  {
    what: "a failure in a part that ends just then",
    args: ["closes only once"],
    failed: ["fails, and its part closes only once it is stopped", "expected 7, got 8"],
    interrupted: [],
    kept: ["part-0.jsonl"],
  },
]
for (const { what, args, failed, interrupted, kept } of FAILURES)
  test(
    `when the time is over, ${what} is still shown as one, and its logs stay`,
    async () => {
      const { text, results, logs } = await untilTimeIsOver(...args)
      const done = results.filter(({ isInterrupted }) => !isInterrupted)
      expect(done.map(({ name, problem }) => [name, problem])).toEqual([failed])
      expect(results.slice(done.length).map(({ name }) => name)).toEqual(interrupted)
      expect(text).toContain(`WRONG  ${failed.join(` — ${IN_BUN}\n  `)}\n`)
      expect(text.split("INTERRUPTED  ")).toHaveLength(interrupted.length + 1)
      expect(text).toContain(`WRONG  ${IN_BUN}: 0 of 1 right`)
      expect(logs).toEqual(kept)
    },
    HANG_MS,
  )

test(
  "when the time is over, a part that was only closing shows what failed there, and its logs stay",
  async () => {
    const { text, results, logs } = await untilTimeIsOver("one closer fails")
    expect(results.map(({ problem }) => problem)).toEqual([undefined])
    expect(text).toContain(` was through and only closing\n  Error: ${CLOSE_FAILED}\n`)
    expect(text).toContain(`right  ${IN_BUN}: 1 of 1 right`)
    expect(logs).toEqual(["part-0.jsonl"])
  },
  HANG_MS,
)

test(
  "after kill -9 the next run removes the folder, and none that is in use or somebody else's",
  async () => {
    const dead = await hanging()
    dead.kill("SIGKILL")
    await dead.exited
    const [left] = await readdir(root)
    expect(left).toStartWith("wk-")
    const alive = await hanging()
    expect(existsSync(join(root, left!))).toBe(false)
    const inUse = (await readdir(root))[0]!
    // One that only looks like it, and is old.
    const theirs = join(root, "wk-abc123")
    await mkdir(join(theirs, "work"), { recursive: true })
    const old = new Date(Date.now() - HOUR_MS)
    await utimes(theirs, old, old)
    expect(await start("right").exited).toBe(0)
    expect((await readdir(root)).toSorted()).toEqual([inUse, "wk-abc123"].toSorted())
    await rm(theirs, { recursive: true })
    alive.kill("SIGTERM")
    await alive.exited
    await expectClean()
  },
  HANG_MS,
)
