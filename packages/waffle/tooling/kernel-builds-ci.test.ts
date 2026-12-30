/**
 * Which builds of the kernel's core the tests of each CI job open, and which ones the job has by then. A job without one fails only
 * after half an hour, or in one browser. `ci-paths.test.ts` imports this file, so CI runs it.
 *
 * It reads the names that tests write down. A test that puts such a name together by itself is not seen here.
 */
import { Glob, YAML } from "bun"
import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { Core } from "../tests/kernel/core/builds.ts"
import { readCommand } from "../tests/kernel/runner/command.ts"
import { hasAllBuilds } from "../tests/kernel/runner/sites.ts"
import { isBrowser } from "../tests/kernel/runner/names.ts"
import { SUITES } from "../tests/kernel/runner/suites.ts"

const ROOT = resolve(import.meta.dir, "../../..")
const PACKAGE = "packages/waffle"
const SUITE_FILES = `${PACKAGE}/tests/kernel/suites`
/** The folders of the builds. `plain` is the one in the package, whatever `LAB_CORE_MODULES` says. */
const Build = { PLAIN: "plain", CHECKED: "checked", LOADS: "loads" } as const
type Build = (typeof Build)[keyof typeof Build]
const ALL = Object.values(Build)
const WITH_STEPS = [Build.CHECKED, Build.LOADS]
/** By the member of `Core` and by its value, which is what `LAB_CORE` has. */
const BUILDS: Readonly<Record<string, Build>> = {
  RUST: Build.PLAIN,
  CHECKED: Build.CHECKED,
  LOADS: Build.LOADS,
  [Core.RUST]: Build.PLAIN,
  [Core.CHECKED]: Build.CHECKED,
  [Core.LOADS]: Build.LOADS,
}
/** These name a build with steps, but open it only in a run that has chosen it with `LAB_CORE`. */
const ONLY_WHEN_CHOSEN: readonly string[] = [
  `${PACKAGE}/tests/kernel/core/store-check.ts`,
  `${PACKAGE}/tests/kernel/core/recorded-steps.test.ts`,
]
/** Tests that ask this file for a build with steps skip all of them where there is none. */
const ASKS_FOR_STEPS = `${PACKAGE}/tests/kernel/core/stepped.ts`
/** Such a test opens the checked build beside the plain one only where there is one. */
const ONLY_WHERE_THERE: readonly string[] = [
  `${PACKAGE}/tests/kernel/page/image-renewal.test.ts`,
  `${PACKAGE}/tests/kernel/page/lock-recovery.test.ts`,
  `${PACKAGE}/tests/kernel/worker/interrupted-open.test.ts`,
  `${PACKAGE}/tests/kernel/worker/interrupted-terminal.test.ts`,
]
const OPENS =
  /\bcoreFile\(\s*["'`](plain|checked|loads)\/|\b(?:buildOf|modulesFor|prepareCore|chooseCore)\(\s*Core\.(\w+)|\bcore: Core\.(\w+)/g
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")
function buildsNamedIn(text: string, pattern: RegExp): readonly Build[] {
  const names = Array.from(text.matchAll(pattern), (match) => match.slice(1).find(Boolean)!)
  return names.flatMap((name) => BUILDS[name] ?? ALL.find((build) => build === name) ?? [])
}

const transpiler = new Bun.Transpiler({ loader: "ts" })
const imported = new Map<string, readonly string[]>()
function importsOf(path: string): readonly string[] {
  const known = imported.get(path)
  if (known) return known
  const all = transpiler
    .scanImports(read(path))
    .filter((found) => found.path.startsWith(".") && found.path.endsWith(".ts"))
    .map((found) => join(dirname(path), found.path))
    .filter((found) => existsSync(join(ROOT, found)))
  imported.set(path, all)
  return all
}
/** A file and all that it brings along. */
function closureOf(entries: readonly string[]): ReadonlySet<string> {
  const all = new Set(entries)
  // A set also goes through what is added meanwhile.
  for (const path of all) for (const found of importsOf(path)) all.add(found)
  return all
}
function openedBy(entries: readonly string[]): readonly Build[] {
  return Array.from(closureOf(entries))
    .filter((path) => !ONLY_WHEN_CHOSEN.includes(path) && !ONLY_WHERE_THERE.includes(path))
    .flatMap((path) => buildsNamedIn(read(path), OPENS))
}

/** What the suites of a command open. A script that a suite starts by its name gets its build from the suite. */
function openedBySuites(command: string): readonly Build[] {
  const { jobs } = readCommand(command.trim().split(/\s+/))
  return jobs.flatMap(({ suite, engine, kernel, part }) => {
    const { site } = SUITES[suite]!
    const inPage = isBrowser(engine) && site && hasAllBuilds(site(kernel, part)) ? ALL : []
    const file = `${SUITE_FILES}/${suite}.ts`
    const named = existsSync(join(ROOT, file)) ? buildsNamedIn(read(file), /\bCore\.(\w+)/g) : []
    return inPage.concat(named, Build.PLAIN)
  })
}

type Step = Readonly<Record<string, unknown>>
const record = (value: unknown): Step => (value ?? {}) as Step
const textOf = (value: unknown): string => (typeof value === "string" ? value : "")
/** One job as one runner of its matrix has it. */
interface Run {
  readonly name: string
  readonly env: Step
  readonly steps: readonly Step[]
}
const HALF = /^matrix\.half == '(\w+)'$/
function runsOf(file: string): readonly Run[] {
  const jobs = Object.entries(record(record(YAML.parse(read(file))).jobs))
  return jobs.flatMap(([name, value]) => {
    const job = record(value)
    const { include = [{}] } = record(record(job.strategy).matrix)
    return (include as readonly Step[]).map((variant) => ({
      name: [name].concat(Object.values(variant).map(String)).join(" "),
      env: record(job.env),
      steps: ((job.steps ?? []) as readonly Step[])
        .filter((step) => (HALF.exec(textOf(step.if))?.[1] ?? variant.half) === variant.half)
        .map((step) => ({ ...step, run: withMatrix(textOf(step.run), variant) })),
    }))
  })
}
const withMatrix = (run: string, variant: Step): string =>
  run
    .replaceAll(/\\\n/g, " ")
    .replaceAll(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key: string) => String(variant[key]))

const manifest = record(JSON.parse(read("package.json")))
/** The scripts of the repository in the place of their names. */
const spelledOut = (run: string): string =>
  run.replaceAll(/\bbun run (test:sim(?::rust)?)(?=\s|$)/g, (_, name: string) =>
    textOf(record(manifest.scripts)[name]),
  )
const TESTS = /(?:^|\s)((?:\.\/)?[\w./*-]*(?:tests|core)(?:\/[\w./*-]+)?)(?=\s|$)/g
/** The files with tests that a command names, by themselves, by a pattern or by their folder. */
function testsNamedIn(run: string, cwd: string): readonly string[] {
  if (!/\bbun test\b|test-stall\/reporter\.ts|core\/listed\.ts/.test(run)) return []
  return Array.from(run.matchAll(TESTS), (match) => match[1]!).flatMap((name) => {
    // `reporter.ts` runs in the package, wherever it is called from.
    const from = name.startsWith("./tests") ? PACKAGE : cwd
    const path = relative(ROOT, resolve(ROOT, from, name))
    const pattern = path.endsWith(".ts") ? path : `${path}/**/*.test.ts`
    return Array.from(new Glob(pattern).scanSync(ROOT))
  })
}
function openedIn(step: Step): readonly Build[] {
  const run = spelledOut(textOf(step.run)).replaceAll('"$(nproc)"', "4")
  const suites = Array.from(run.matchAll(/tests\/kernel\/run\.ts ([^)\n]+)/g), (match) =>
    openedBySuites(match[1]!),
  )
  const chosen = Array.from(run.matchAll(/\bLAB_CORE=(\S+)/g), (match) => BUILDS[match[1]!]!)
  const tests = testsNamedIn(run, textOf(step["working-directory"]) || ".")
  return suites.flat().concat(chosen, openedBy(tests))
}
/** `prepare.ts` of the suites makes the packaged build by itself. */
function madeIn({ uses, run }: Step, { env }: Run): readonly Build[] {
  const command = textOf(run)
  if (command.includes('scripts/build-kernel.ts "$LAB_CORE_MODULES"') && env.LAB_CORE_MODULES)
    return WITH_STEPS
  if (uses === "./.github/actions/kernel-wasm" || command.includes("tests/kernel/run.ts "))
    return [Build.PLAIN]
  return []
}

interface Opened {
  readonly by: string
  readonly builds: readonly Build[]
  readonly missing: readonly Build[]
}
function openedInRun(run: Run): readonly Opened[] {
  const made = new Set<Build>()
  return run.steps.flatMap((step) => {
    for (const build of madeIn(step, run)) made.add(build)
    const builds = Array.from(new Set(openedIn(step)))
    const missing = builds.filter((build) => !made.has(build))
    const by = `${run.name}: ${textOf(step.name) || textOf(step.run)}`
    return builds.length > 0 ? { by, builds: builds.toSorted(), missing } : []
  })
}
const workflows = Array.from(new Glob(".github/workflows/*.yml").scanSync({ cwd: ROOT, dot: true }))
const opened = workflows.flatMap(runsOf).flatMap(openedInRun)

test("each CI job has every build of the kernel's core that its tests open", () => {
  expect(opened.filter(({ missing }) => missing.length > 0)).toEqual([])
})

test("that sees the tests of the package, of the checked core and of the browsers", () => {
  const buildsOf = (name: string): readonly Build[] | undefined =>
    opened.find(({ by }) => by.includes(name))?.builds
  expect(buildsOf("Run package tests")).toEqual([Build.PLAIN])
  expect(buildsOf("Run the tests with real programs on the checked core")).toEqual([
    Build.CHECKED,
    Build.PLAIN,
  ])
  expect(buildsOf("Break a call of the checked core down")).toEqual(ALL.toSorted())
  expect(buildsOf("Try the core alone")).toEqual(ALL.toSorted())
  expect(opened.filter(({ by }) => by.startsWith("browser-")).length).toBeGreaterThanOrEqual(4)
})

test("a file that opens a build only when a run has chosen it still names one", () => {
  for (const path of ONLY_WHEN_CHOSEN)
    expect(
      buildsNamedIn(read(path), OPENS).some((build) => WITH_STEPS.some((one) => one === build)),
      path,
    ).toBe(true)
})

/** The files with tests that a run gives to `core` once it has made the builds with steps. */
function testsWithSteps(run: Run, core: Core): readonly string[] {
  const first = run.steps.findIndex((step) => madeIn(step, run) === WITH_STEPS)
  if (first === -1) return []
  return run.steps.slice(first + 1).flatMap((step) =>
    textOf(step.run)
      .split("\n")
      .filter((line) => new RegExp(`\\bLAB_CORE=${core}(?=\\s)`).test(line))
      .flatMap((line) => testsNamedIn(line, textOf(step["working-directory"]) || ".")),
  )
}
test("what a Worker of the checked core leaves is recovered by that and by the plain one, in a job with both", () => {
  const asking = Array.from(new Glob(`${PACKAGE}/tests/kernel/**/*.test.ts`).scanSync(ROOT))
    .filter((path) => importsOf(path).includes(ASKS_FOR_STEPS))
    .toSorted()
  expect(asking).toEqual(ONLY_WHERE_THERE.toSorted())
  const runs = workflows.flatMap(runsOf)
  for (const core of [Core.CHECKED, Core.RUST]) {
    const given = new Set(runs.flatMap((run) => testsWithSteps(run, core)))
    expect([core, asking.filter((path) => !given.has(path))]).toEqual([core, []])
  }
})

/** What in a page asks its site for a build with steps, and what a suite says to it for that. */
const ASKED_IN_PAGES: Readonly<Record<string, string | undefined>> = {
  "lab/combined/broken-call.ts": "brokenCall",
  // The page of `Site.Core`, which always has them.
  "packages/waffle/tests/kernel/hosts/core-worker.ts": undefined,
}
test("only suites whose site has all builds ask a page for one with steps", () => {
  const pages = ["lab/**/*.ts", `${PACKAGE}/tests/**/*.ts`]
    .flatMap((files) => Array.from(new Glob(files).scanSync(ROOT)))
    .filter((path) => /\bfetch\(["'`]\/core\//.test(read(path)))
  expect(pages.toSorted()).toEqual(Object.keys(ASKED_IN_PAGES).toSorted())
  const asked = Object.values(ASKED_IN_PAGES).filter((op) => op !== undefined)
  for (const path of new Glob(`${SUITE_FILES}/*.ts`).scanSync(ROOT)) {
    if (!asked.some((op) => read(path).includes(`"${op}"`))) continue
    const { site, parts } = SUITES[path.slice(SUITE_FILES.length + 1, -".ts".length)]!
    for (const part of parts) expect(hasAllBuilds(site!("new", part)), `${path} ${part}`).toBe(true)
  }
})
