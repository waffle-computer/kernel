/** What `bin/check` runs for a change, and what it says when something fails. */
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { changeOf, inWords, runInOrder } from "./check-change.ts"
import { type Check, Need, plan, ROOT } from "./check-rules.ts"
import { selectChanges } from "./ci-selection.ts"

const CORE = "the core as the kernel's tests need it"
const scratch = mkdtempSync(join(tmpdir(), "waffle-check-test-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const planOf = (all: boolean, lacks: string | undefined, ...files: readonly string[]) =>
  plan({ base: "old", now: "new", files, selection: selectChanges(...files) }, all, () => lacks)
const namesOf = (checks: readonly Check[]) => checks.map(({ name }) => name)

test("every change gets the gates, compared with the commit that was found", () => {
  const { checks } = planOf(false, undefined, "docs/network.md")
  expect(namesOf(checks)).toEqual([
    "a changeset for each published package that changed",
    "bun run check:kernel-tables",
    "bun run prepare:package",
    "bun run quality",
    "the workflows",
    "lint suppressions",
    "bun run test:ci",
    "the unit tests that import something that changed",
  ])
  expect(checks.find(({ name }) => name === "bun run quality")?.env).toEqual({
    WAFFLE_CHECK_BASE: "old",
  })
})

test("the core for tests is built once, before each suite that opens it", () => {
  for (const [isWhole, file] of [
    [true, "packages/waffle/store/clock.ts"],
    [true, "crates/kernel/core/src/pipes.rs"],
    [false, "crates/kernel/core/src/pipes.rs"],
  ] as const) {
    const { checks } = planOf(isWhole, undefined, file)
    const names = namesOf(checks)
    expect(
      names.filter((name) => name === CORE),
      file,
    ).toHaveLength(1)
    const first = checks.findIndex(({ env }) => env?.LAB_CORE_MODULES !== undefined)
    expect(first, file).toBeGreaterThan(names.indexOf(CORE))
  }
})

test("the long checks name each browser, also one that isn't installed", () => {
  const { checks, leftOut } = planOf(true, undefined, "packages/waffle/browser/net/outbound.ts")
  const named = namesOf(checks).concat(leftOut).join("\n")
  for (const engine of ["chromium", "firefox", "webkit"]) {
    expect(named).toContain(`the kernel in ${engine}`)
    expect(named).toContain(`test:browser --engine ${engine}`)
  }
})

test("a check that this computer can't run is named with its reason", () => {
  const pipes = "packages/waffle/tests/programs/pipes/pipe-ends.c"
  expect(namesOf(planOf(false, undefined, pipes).checks)).toContain("the programs that changed")
  const { checks, leftOut } = planOf(false, `needs ${Need.Linux}`, pipes)
  expect(namesOf(checks)).not.toContain("the programs that changed")
  expect(leftOut).toEqual([
    "bun run test:ci: needs Linux",
    "the programs that changed: needs Linux",
  ])
})

test("nothing runs after a failure of what the others read", () => {
  const check = (name: string, isFirst = false): Check => ({
    name,
    command: [],
    takes: "",
    isFirst,
  })
  const checks = [check("changeset"), check("tables", true), check("tests")]
  const run = (...wrong: readonly string[]) =>
    runInOrder(checks, (one) => ({ check: one, isRight: !wrong.includes(one.name), ms: 0 }))
  expect(run("tables").map(({ check: { name } }) => name)).toEqual(["changeset", "tables"])
  expect(run("changeset")).toHaveLength(3)
})

test("a line to run a check again has the tools, the folder and the variables", () => {
  const check: Check = {
    name: "suite",
    command: ["bun", "tests/kernel/run.ts", "a case's name"],
    folder: join(ROOT, "packages/waffle"),
    env: { LAB_CORE_MODULES: "/a folder" },
    takes: "",
  }
  expect(inWords(check)).toBe(
    `(cd packages/waffle && LAB_CORE_MODULES='/a folder' ../../bin/run bun tests/kernel/run.ts 'a case'\\''s name')`,
  )
})

test("a change is all files as they are, and the index stays as it was", () => {
  const git = (...args: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(
      "git",
      ["-c", "user.name=a", "-c", "user.email=a@localhost"].concat(args),
      {
        cwd: scratch,
        encoding: "utf8",
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    )
    expect(stderr).toBe("")
    expect(status).toBe(0)
    return stdout.trim()
  }
  git("init", "--quiet", "--initial-branch=main")
  writeFileSync(join(scratch, "one"), "1\n")
  git("add", "one")
  git("commit", "--quiet", "--message", "first")
  const first = git("rev-parse", "HEAD")
  git("update-ref", "refs/remotes/upstream/main", first)
  writeFileSync(join(scratch, "two"), "2\n")
  git("add", "two")
  writeFileSync(join(scratch, "one"), "changed\n")
  writeFileSync(join(scratch, "three"), "3\n")
  const status = git("status", "--porcelain")
  const index = readFileSync(join(scratch, ".git/index"))

  const { base, now, files } = changeOf(scratch)
  expect(base).toBe(first)
  expect(files).toEqual(["one", "three", "two"])
  expect(git("show", `${now}:one`)).toBe("changed")
  expect(git("status", "--porcelain")).toBe(status)
  expect(readFileSync(join(scratch, ".git/index"))).toEqual(index)
  expect(() => changeOf(scratch, "nothing")).toThrow("There is no commit nothing")
})
