/**
 * Runs what a change needs before a pull request: `bin/check`, or `bin/check --help`. CI's own path filters say which jobs
 * the change starts, see `ci-selection.ts`. `check-rules.ts` says how much of them is worth its time here.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { parseArgs } from "node:util"
import { type Change, type Check, plan, ROOT } from "./check-rules.ts"
import { selectChanges, selectedJobs } from "./ci-selection.ts"

const USAGE = `Usage: bin/check [--all] [--plan] [--base COMMIT]

  Compares your files, also those that you haven't committed, with where your branch left main,
  and runs the checks that find most mistakes in minutes. CI runs the rest.

  --all   also the long checks that CI has for this change, as far as this computer can run them.
          It takes hours
  --plan  only says what would run
  --base  another commit to compare with. Otherwise upstream/main or origin/main
`
const EXIT = { Right: 0, Wrong: 1, Usage: 2 } as const

export class CheckError extends Error {}

function git(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): string {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 1 << 28,
  })
  if (status !== 0) throw new CheckError(`git ${args[0]} failed: ${stderr.trim()}`)
  return stdout.trim()
}
const hasCommit = (root: string, name: string): boolean =>
  spawnSync("git", ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], { cwd: root })
    .status === 0

/** Puts the files as they are into a commit of its own. The index and all branches stay as they were. */
function commitOfFiles(root: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-check-"))
  const env = {
    GIT_INDEX_FILE: join(scratch, "index"),
    GIT_AUTHOR_NAME: "check",
    GIT_AUTHOR_EMAIL: "check@localhost",
    GIT_COMMITTER_NAME: "check",
    GIT_COMMITTER_EMAIL: "check@localhost",
  }
  try {
    git(root, ["read-tree", "HEAD"], env)
    git(root, ["add", "--all"], env)
    const tree = git(root, ["write-tree"], env)
    return git(root, ["commit-tree", tree, "-p", "HEAD", "-m", "The files as they are"], env)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const MAIN_BRANCHES = ["upstream/main", "origin/main"] as const
export function changeOf(root: string, wanted?: string): Change {
  const main = wanted ?? MAIN_BRANCHES.find((name) => hasCommit(root, name))
  if (main === undefined || !hasCommit(root, main))
    throw new CheckError(
      `There is no commit ${main ?? MAIN_BRANCHES.join(" or ")} to compare with. Get it with: git fetch origin main:refs/remotes/origin/main`,
    )
  const now = commitOfFiles(root)
  const base = git(root, ["merge-base", main, now])
  const files = git(root, ["diff", "--name-only", "--no-renames", "-z", base, now])
    .split("\0")
    .filter(Boolean)
  return { base, now, files, selection: selectChanges(...files) }
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(0)} s`

export interface Result {
  readonly check: Check
  readonly isRight: boolean
  readonly ms: number
}
function run(check: Check): Result {
  console.log(`\n=== ${check.name} (${check.takes})`)
  const started = performance.now()
  const [program = "", ...args] = check.command
  const { status } = spawnSync(program, args, {
    cwd: check.folder ?? ROOT,
    env: { ...process.env, ...check.env },
    stdio: "inherit",
  })
  return { check, isRight: status === 0, ms: performance.now() - started }
}
const PLAIN = /^[\w./:=@,+-]+$/
const quoted = (word: string): string =>
  PLAIN.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
/** The same check as one line for a terminal at the root of the repository. */
export function inWords(check: Check): string {
  const folder = relative(ROOT, check.folder ?? ROOT)
  const env = Object.entries(check.env ?? {}).map(([name, value]) => `${name}=${quoted(value)}`)
  const up = relative(folder, "bin/run")
  const line = env.concat(up, check.command.map(quoted)).join(" ")
  return folder === "" ? line : `(cd ${quoted(folder)} && ${line})`
}

/** Runs them in order, up to one that the later ones need and that fails. */
export function runInOrder(
  checks: readonly Check[],
  one: (check: Check) => Result,
): readonly Result[] {
  const results: Result[] = []
  for (const check of checks) {
    const result = one(check)
    results.push(result)
    if (check.isFirst && !result.isRight) break
  }
  return results
}
function tellResults(results: readonly Result[], checks: readonly Check[]): void {
  console.log("\n=== Results")
  for (const { check, isRight, ms } of results)
    console.log(`${isRight ? "right  " : "WRONG  "}  ${check.name}, ${seconds(ms)}`)
  for (const { name } of checks.slice(results.length)) console.log(`not run  ${name}`)
  const wrong = results.filter(({ isRight }) => !isRight)
  if (wrong.length > 0) console.log("\nTo run one of them again:")
  for (const { check } of wrong) console.log(`  ${inWords(check)}`)
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: Array.from(argv),
    options: {
      all: { type: "boolean", default: false },
      plan: { type: "boolean", default: false },
      base: { type: "string" },
      help: { type: "boolean", default: false },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return EXIT.Right
  }
  const change = changeOf(ROOT, values.base)
  if (change.files.length === 0) {
    console.log(`Nothing changed since ${change.base.slice(0, 10)}.`)
    return EXIT.Right
  }
  const { checks, leftOut } = plan(change, values.all)
  console.log(`${change.files.length} files changed since ${change.base.slice(0, 10)}. The checks:`)
  for (const check of checks) console.log(`  ${check.name} (${check.takes})\n    ${inWords(check)}`)
  if (values.plan) {
    tellRest(change, leftOut)
    return EXIT.Right
  }
  const results = runInOrder(checks, run)
  tellResults(results, checks)
  tellRest(change, leftOut)
  return results.length === checks.length && results.every(({ isRight }) => isRight)
    ? EXIT.Right
    : EXIT.Wrong
}
function tellRest({ selection }: Change, leftOut: readonly string[]): void {
  if (leftOut.length > 0) console.log(`\nLeft to CI:\n  ${leftOut.join("\n  ")}`)
  const jobs = ["Core"].concat(selectedJobs(selection))
  console.log(
    `\nA pull request also starts these jobs, which do more than was asked for here:\n  ${jobs.join("\n  ")}`,
  )
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof CheckError) && !(error instanceof TypeError)) throw error
    console.error(`${error.message}\n\n${USAGE}`)
    process.exitCode = EXIT.Usage
  }
}
