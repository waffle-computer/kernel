import { expect, setDefaultTimeout, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CommandCleanupError, startOwned } from "../scripts/owned-command.ts"
import { scratchTemplate, SUPERVISED_TMPDIR_LAYOUT } from "../testing/browser-tmpdir.ts"
import { sourceClosure } from "./helpers/source-graph.ts"
import { testCap } from "./subprocess-caps.ts"

/** Every test runs the matrix command (`scripts/matrix-entry.ts`) under this limit. */
const MATRIX_LIMIT_MS = 45_000
setDefaultTimeout(testCap(1, MATRIX_LIMIT_MS))

const REPORTER = "tests/page-runner/browser-controls-runner.ts"
const PREPARE = `${REPORTER} --prepare`
const browserRunner = (name: string) => `tests/${name}-browser-runner.ts`
const pairedRunners = ["browser-navigation", "display-rebind", "audio", "media"].map(browserRunner)
const parallelCommands = pairedRunners
  .map((runner) => `${runner} chromium firefox`)
  .concat(`${browserRunner("gpu-native")} chromium`)
const webkitCommands = pairedRunners
  .concat(browserRunner("bootstrap-arrival"))
  .map((runner) => `${runner} webkit`)
const reporterCommands = ["chromium", "firefox", "webkit"].map(
  (engine) => `${REPORTER} ${engine} --prepared`,
)
const fullCommands = parallelCommands.concat(webkitCommands, PREPARE, reporterCommands)

const matrixEntry = `
import { writeFileSync } from "node:fs";
let failures = [];
try {
  await import("./test-browser.ts");
} catch (error) {
  failures = error instanceof AggregateError ? error.errors.map((entry) => entry.message) : [String(error)];
  throw error;
} finally {
  writeFileSync("failures.json", JSON.stringify(failures));
}
`

/** Stands for the supervisor: it notes each command and how many ran at once. */
const fakeSupervisor = `
import { appendFileSync, writeFileSync } from "node:fs";
const failing = JSON.parse(process.env.MATRIX_FAIL);
let active = 0;
let peak = 0;
export async function runBrowserSuite(command) {
  const line = command.slice(1).join(" ");
  appendFileSync("commands", line + "\\n");
  peak = Math.max(peak, ++active);
  writeFileSync("peak", String(peak));
  await Bun.sleep(5);
  active--;
  if (failing.includes(line)) throw Error("fixture failure");
}
`

/** Stands for a suite: it notes its command, and that the real supervisor gave it a directory of its own. */
const fakeSuite = `
import { appendFileSync, statSync } from "node:fs";
const line = process.argv[1].slice(process.cwd().length + 1) + process.argv.slice(2).map((arg) => " " + arg).join("");
appendFileSync("commands", line + "\\n");
const scratch = process.env.STORAGE_SCRATCH_ROOT;
if (!statSync(scratch).isDirectory()) throw Error("scratch missing");
if (process.platform === "linux" && !scratch.startsWith(process.cwd() + "/wb-")) throw Error("scratch not supervisor-owned");
if (JSON.parse(process.env.MATRIX_FAIL).includes(line)) throw Error("fixture failure");
`

interface MatrixRun {
  readonly commands: readonly string[]
  readonly failures: readonly string[]
  readonly failed: boolean
  readonly peak: number
}
interface MatrixOptions {
  readonly group?: string
  readonly failing?: readonly string[]
  readonly args?: readonly string[]
}

async function textOf(path: string): Promise<string> {
  const file = Bun.file(path)
  return (await file.exists()) ? await file.text() : ""
}

async function runMatrix(root: string, options: MatrixOptions): Promise<MatrixRun> {
  await mkdir(join(root, "scripts"), { recursive: true })
  await writeFile(join(root, "scripts/matrix-entry.ts"), matrixEntry)
  const command = [process.execPath, "scripts/matrix-entry.ts"].concat(options.args ?? [])
  const result = await startOwned(command, {
    cwd: root,
    output: "pipe",
    env: {
      ...process.env,
      WAFFLE_BROWSER_GROUP: options.group,
      MATRIX_FAIL: JSON.stringify(options.failing ?? []),
      STORAGE_SCRATCH_ROOT: root,
    },
    timeoutMs: MATRIX_LIMIT_MS,
  }).result
  expect(result.timedOut, result.stderr).toBe(false)
  return {
    commands: (await textOf(join(root, "commands"))).split("\n").filter(Boolean),
    failures: JSON.parse(await textOf(join(root, "failures.json"))) as string[],
    failed: result.exitCode !== 0,
    peak: Number(await textOf(join(root, "peak"))),
  }
}

/** Runs `use` in a directory that goes afterwards, unless a process may still use it. */
async function inScratch<T>(template: string, use: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(template)
  let isKept = false
  try {
    return await use(root)
  } catch (error) {
    isKept = error instanceof CommandCleanupError
    throw error
  } finally {
    if (isKept) console.error(`Retained browser matrix scratch: ${root}`)
    else await rm(root, { recursive: true, force: true })
  }
}

/** The matrix command with a stand-in for the supervisor. */
function discover(options: MatrixOptions = {}): Promise<MatrixRun> {
  return inScratch(join(tmpdir(), "waffle-matrix-"), async (root) => {
    await mkdir(join(root, "scripts"))
    await copyFile(
      join(import.meta.dir, "../scripts/test-browser.ts"),
      join(root, "scripts/test-browser.ts"),
    )
    await writeFile(join(root, "scripts/browser-command.ts"), fakeSupervisor)
    return await runMatrix(root, options)
  })
}

/** The matrix command with the real supervisor, which starts a stand-in for each suite. */
function supervised(failing: readonly string[]): Promise<MatrixRun> {
  const template = scratchTemplate("wbm-", { layout: SUPERVISED_TMPDIR_LAYOUT })
  return inScratch(template, async (root) => {
    for (const path of sourceClosure([
      "scripts/test-browser.ts",
      "scripts/browser-supervisor.ts",
    ])) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await copyFile(join(import.meta.dir, "..", path), join(root, path))
    }
    for (const runner of new Set(fullCommands.map((command) => command.split(" ")[0]!))) {
      await mkdir(dirname(join(root, runner)), { recursive: true })
      await writeFile(join(root, runner), fakeSuite)
    }
    const run = await runMatrix(root, { failing })
    expect((await readdir(root)).filter((name) => name.startsWith("wb-"))).toEqual([])
    return run
  })
}

const failuresOf = (commands: readonly string[]) => commands.map((command) => `${command} failed`)

test("every suite of the matrix exists", async () => {
  for (const command of fullCommands) {
    const [runner = ""] = command.split(" ")
    expect(await Bun.file(join(import.meta.dir, "..", runner)).exists(), runner).toBe(true)
  }
})

test("the real supervisor runs every suite once and cleans up after it", async () => {
  const run = await supervised([])
  expect(run.failures).toEqual([])
  expect(run.failed).toBe(false)
  expect(run.commands.toSorted()).toEqual(fullCommands.toSorted())
})

test("suites that fail under the real supervisor block without hiding the others", async () => {
  const failing = [parallelCommands[0]!, webkitCommands[0]!, reporterCommands[2]!]
  const run = await supervised(failing)
  expect(run.failed).toBe(true)
  expect(run.failures.toSorted()).toEqual(failuresOf(failing).toSorted())
  expect(run.commands.toSorted()).toEqual(fullCommands.toSorted())
})

for (const command of fullCommands)
  test.concurrent(`a failure of "${command}" blocks without hiding other suites`, async () => {
    const run = await discover({ failing: [command] })
    expect(run.failed).toBe(true)
    expect(run.failures).toEqual(failuresOf([command]))
    expect(run.commands.toSorted()).toEqual(fullCommands.toSorted())
  })

test("the CI shards run each command of the matrix exactly once within their limits", async () => {
  const [full, runtime, reporter, parallel, serial] = await Promise.all(
    [undefined, "runtime", "reporter", "parallel", "serial"].map((group) => discover({ group })),
  )
  const sorted = (...runs: (MatrixRun | undefined)[]) =>
    runs.flatMap((run) => run!.commands).toSorted()
  expect(sorted(full)).toEqual(fullCommands.toSorted())
  expect(sorted(runtime, reporter)).toEqual(sorted(full))
  expect(sorted(parallel, serial)).toEqual(sorted(full))
  expect(sorted(parallel)).toEqual(parallelCommands.toSorted())
  expect(reporter!.commands[0]).toBe(PREPARE)
  expect(parallel!.peak).toBeGreaterThan(1)
  expect(parallel!.peak).toBeLessThanOrEqual(6)
  expect(serial!.peak).toBeGreaterThan(1)
  expect(serial!.peak).toBeLessThanOrEqual(4)
  expect(reporter!.peak).toBe(3)
})

test("WebKit starts after the suites of the other engines, also when one of them failed", async () => {
  const failing = [`${browserRunner("gpu-native")} chromium`]
  const run = await discover({ group: "runtime", failing })
  expect(run.failures).toEqual(failuresOf(failing))
  expect(run.commands.slice(0, parallelCommands.length).toSorted()).toEqual(
    parallelCommands.toSorted(),
  )
})

test("an unknown CI shard fails before dispatch", async () => {
  const run = await discover({ group: "unknown" })
  expect(run.failed).toBe(true)
  expect(run.commands).toEqual([])
  expect(run.failures).toEqual(["Error: Unknown WAFFLE_BROWSER_GROUP: unknown"])
})

test("filters narrow the engines and the suites", async () => {
  const run = await discover({
    args: ["--engine", "chromium", "--filter", "gpu-native", "--filter=audio-browser-runner"],
  })
  expect(run.failed).toBe(false)
  expect(run.commands.toSorted()).toEqual([
    `${browserRunner("audio")} chromium`,
    `${browserRunner("gpu-native")} chromium`,
  ])
})

test("a filter that matches reporter controls runs their preparation once, and first", async () => {
  const run = await discover({
    args: ["--engine", "chromium", "--engine=webkit", "--filter", "browser-controls-runner"],
  })
  expect(run.failed).toBe(false)
  expect(run.commands[0]).toBe(PREPARE)
  expect(run.commands.slice(1).toSorted()).toEqual([reporterCommands[0]!, reporterCommands[2]!])
})

test("a wrong engine and a filter without a match fail before dispatch", async () => {
  const [wrongEngine, noMatch, noEngine] = await Promise.all([
    discover({ args: ["--engine", "chromium", "--engine", "safari"] }),
    discover({ args: ["--filter", "does-not-exist-runner"] }),
    discover({ args: ["--engine", "firefox", "--filter", "gpu-native"] }),
  ])
  for (const run of [wrongEngine, noMatch, noEngine]) {
    expect(run.failed).toBe(true)
    expect(run.commands).toEqual([])
  }
  expect(String(wrongEngine.failures)).toContain("Unknown browser engine: safari")
  expect(String(noMatch.failures)).toContain("No browser tasks matched")
  expect(String(noEngine.failures)).toContain("No browser tasks matched")
})
