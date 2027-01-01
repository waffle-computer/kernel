/** Which checks a change needs, how much of them is worth its time before a pull request, and what they need. */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, resolve } from "node:path"
import { chromium, firefox, webkit } from "playwright"
import { LAUNCH } from "../packages/waffle/tests/kernel/compare/linux/sandbox.ts"
import { BASE_VARIABLE } from "../packages/waffle/tooling/owners/git-base.ts"
import type { Selection } from "./ci-selection.ts"

export const ROOT = resolve(import.meta.dir, "..")
const RUNTIME = join(ROOT, "packages/waffle")
const RELAY = join(ROOT, "packages/waffle-relay")
/** The core in the builds that only tests have. */
const MODULES = join(ROOT, ".build/check/core")
/** One part of the kernel's suites in Bun keeps about one processor busy. */
const SIDE_BY_SIDE = ["--side-by-side", String(availableParallelism())]
const SUITE_MINUTES = ["--minutes", "120"]

/** What not every computer has. */
export const Need = {
  Linux: "Linux",
  LinuxX64: "Linux on x64",
  LinuxX64Namespaces: "Linux on x64 with namespaces",
} as const
export type Need = (typeof Need)[keyof typeof Need]
/** Why this computer can't have it. */
function lackingHere(need: Need): string | undefined {
  if (process.platform !== "linux") return `needs ${need}`
  if (need === Need.Linux) return undefined
  if (process.arch !== "x64") return `needs ${need}`
  if (need === Need.LinuxX64) return undefined
  const [program = "", ...args] = LAUNCH.concat("true")
  const { status, stderr } = spawnSync(program, args, { encoding: "utf8" })
  if (status === 0) return undefined
  return `can't make namespaces for several users here: ${String(stderr).trim()}`
}

const BROWSERS = [chromium, firefox, webkit].map((browser) => ({
  engine: browser.name(),
  missing: existsSync(browser.executablePath()) ? undefined : "needs bin/setup --browsers",
}))

const Depth = { Short: "short", All: "all", ShortOnly: "short only" } as const
type Depth = (typeof Depth)[keyof typeof Depth]

export interface Change {
  /** The commit where the branch left main. */
  readonly base: string
  /** A commit with the files as they are now. No branch has it. */
  readonly now: string
  readonly files: readonly string[]
  readonly selection: Selection
}
export interface Check {
  readonly name: string
  readonly command: readonly string[]
  readonly folder?: string
  readonly env?: Readonly<Record<string, string>>
  /** On four processors. */
  readonly takes: string
  /** What the others read. When it fails, they would judge something old. */
  readonly isFirst?: boolean
  readonly needs?: Need
  /** What `bin/setup` would add. */
  readonly missing?: string
}
interface Rule {
  /** `short only` is for what a longer check of `--all` contains. */
  readonly depth: Depth
  readonly when: (change: Change) => boolean
  readonly checks: (change: Change) => readonly Check[]
}

const always = () => true
const below =
  (...folders: readonly string[]) =>
  ({ files }: Change) =>
    files.some((file) => folders.some((folder) => file.startsWith(folder)))
const starts =
  (output: string) =>
  ({ selection }: Change) =>
    selection[output] === "true"
const script = (name: string, takes: string, ...args: readonly string[]): Check => ({
  name: ["bun run", name].concat(args).join(" "),
  command: ["bun", "run", name].concat(args),
  takes,
})
const shell = (file: string, takes: string): Check => ({
  name: file,
  command: [`./${file}`],
  takes,
})
const suites = (name: string, takes: string, ...args: readonly string[]): Check => ({
  name,
  command: ["bun", "tests/kernel/run.ts"].concat(args, SIDE_BY_SIDE, SUITE_MINUTES),
  folder: RUNTIME,
  takes,
})
const CORE_FOR_TESTS: Check = {
  name: "the core as the kernel's tests need it",
  command: ["bun", "scripts/build-kernel.ts", MODULES],
  folder: RUNTIME,
  takes: "30 s",
  isFirst: true,
}
/** Suites that ask the builds of the core which only tests have. */
const coreSuites = (...args: Parameters<typeof suites>): Check => ({
  ...suites(...args),
  env: { LAB_CORE_MODULES: MODULES },
})
const one = (check: Check) => () => [check]

const PROGRAM_CASES = /^packages\/waffle\/tests\/programs\/([^/]+)\//
/** The folders with programs and their cases in which something changed, as words that the runner looks for in their names. */
const changedCases = ({ files }: Change): string[] =>
  Array.from(new Set(files.flatMap((file) => PROGRAM_CASES.exec(file)?.[1] ?? []))).map(
    (folder) => `${folder}/`,
  )
const changesKernel = below(
  "crates/kernel/",
  "packages/waffle/kernel/",
  "packages/waffle/tests/kernel/",
)

/** In the order in which they run. What makes files comes before what reads them. */
const RULES: readonly Rule[] = [
  {
    depth: Depth.Short,
    when: always,
    checks: ({ base, now }) => [
      {
        name: "a changeset for each published package that changed",
        command: ["bun", "tools/ci-changeset-check.ts", base, now],
        takes: "1 s",
      },
      // Before anything builds the core, because a build writes these files anew.
      { ...script("check:kernel-tables", "1 s"), folder: RUNTIME, isFirst: true },
      { ...script("prepare:package", "1 min after a change in Rust"), isFirst: true },
    ],
  },
  {
    depth: Depth.Short,
    when: below("crates/kernel/"),
    checks: one(shell("crates/kernel/check.sh", "2 min")),
  },
  {
    depth: Depth.Short,
    when: below("packages/waffle-relay/server/"),
    checks: one(shell("packages/waffle-relay/server/check.sh", "2 min")),
  },
  {
    depth: Depth.Short,
    when: always,
    checks: ({ base }) => [
      { ...script("quality", "2 min"), env: { [BASE_VARIABLE]: base } },
      { name: "the workflows", command: ["bunx", "standards", "actionlint"], takes: "1 s" },
      { name: "lint suppressions", command: ["bunx", "standards", "suppressions"], takes: "2 s" },
      // CI's own installer of Bun and Node knows no other system.
      { ...script("test:ci", "20 s"), needs: Need.LinuxX64 },
    ],
  },
  {
    depth: Depth.Short,
    when: below("tools/", "scripts/"),
    checks: () => [
      script("check:tools", "5 s"),
      {
        name: "the types of scripts/",
        command: ["bunx", "tsc", "-p", "../../scripts/tsconfig.json"],
        folder: RUNTIME,
        takes: "2 s",
      },
      { ...script("test:tools", "30 s"), needs: Need.Linux },
    ],
  },
  {
    depth: Depth.Short,
    when: below("site/"),
    checks: () => [
      { ...script("build", "10 s"), name: "the site's build", folder: join(ROOT, "site") },
      { ...script("test", "1 s"), name: "the site's tests", folder: join(ROOT, "site") },
    ],
  },
  { depth: Depth.Short, when: starts("relay"), checks: one(script("relay:check", "1 min")) },
  {
    depth: Depth.Short,
    when: below("crates/wafflify"),
    checks: one(shell("crates/wafflify/check.sh", "5 min")),
  },
  {
    depth: Depth.Short,
    when: (change) => changedCases(change).length > 0,
    checks: (change) => [
      {
        ...suites(
          "the programs that changed",
          "1 min",
          "programs",
          "bun",
          "new",
          ...changedCases(change),
        ),
        needs: Need.Linux,
      },
    ],
  },
  {
    depth: Depth.ShortOnly,
    when: changesKernel,
    checks: () => [
      CORE_FOR_TESTS,
      coreSuites("the kernel's calls", "15 min", "core-scripts,written", "bun"),
    ],
  },
  // Last, because what is closer to the change and quicker should speak first.
  {
    depth: Depth.ShortOnly,
    when: always,
    checks: ({ base }) => [
      {
        ...script(
          "test",
          "seconds, or 20 min for what much imports, such as a shared number",
          `--changed=${base}`,
          "--parallel",
          "--pass-with-no-tests",
        ),
        name: "the unit tests that import something that changed",
      },
    ],
  },
  {
    depth: Depth.All,
    when: starts("kernel_core"),
    checks: () => [
      CORE_FOR_TESTS,
      coreSuites(
        "all suites of the kernel's core",
        "80 min",
        "contract,core-scripts,written",
        "bun",
      ),
      {
        ...coreSuites("the kernel's calls beside those of Linux", "15 min", "on-linux", "linux"),
        needs: Need.LinuxX64Namespaces,
      },
      script("test:sim:rust", "40 min"),
    ],
  },
  { depth: Depth.All, when: starts("simulator"), checks: one(script("test:sim", "20 min")) },
  { depth: Depth.All, when: always, checks: one(script("test", "45 min")) },
  {
    depth: Depth.All,
    when: starts("program_sdk"),
    checks: one({ ...script("test:program-sdk", "2 min"), needs: Need.LinuxX64 }),
  },
  {
    depth: Depth.All,
    when: starts("relay"),
    checks: one({
      name: "the relay's ledger and harness",
      command:
        "bun conformance/run.ts --no-build -- bun test --parallel=4 --timeout 300000 conformance/meta".split(
          " ",
        ),
      folder: RELAY,
      takes: "5 min",
    }),
  },
  {
    depth: Depth.All,
    when: starts("browser"),
    checks: () =>
      BROWSERS.flatMap(({ engine, missing }) => [
        {
          ...suites(
            `the kernel in ${engine}`,
            "35 min",
            "change",
            engine,
            "new",
            "--known-seconds",
            "5",
          ),
          needs: Need.Linux,
          missing,
        },
        { ...script("test:browser", "15 min", "--engine", engine), missing },
      ]),
  },
]

export interface Plan {
  readonly checks: readonly Check[]
  /** What this computer can't run, with the reason. */
  readonly leftOut: readonly string[]
}
export function plan(
  change: Change,
  all: boolean,
  lacks: (need: Need) => string | undefined = lackingHere,
): Plan {
  const skipped = all ? Depth.ShortOnly : Depth.All
  const wanted = RULES.filter(({ depth, when }) => depth !== skipped && when(change)).flatMap(
    ({ checks }) => checks(change),
  )
  const reasonOf = ({ needs, missing }: Check) =>
    (needs === undefined ? undefined : lacks(needs)) ?? missing
  return {
    checks: Array.from(new Map(wanted.map((check) => [check.name, check])).values()).filter(
      (check) => reasonOf(check) === undefined,
    ),
    leftOut: wanted.flatMap((check) => {
      const reason = reasonOf(check)
      return reason === undefined ? [] : [`${check.name}: ${reason}`]
    }),
  }
}
