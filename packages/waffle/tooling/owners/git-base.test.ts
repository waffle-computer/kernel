import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkOwners, createOwnersSession } from "./check.ts"
import { BASE_VARIABLE, resolveBaseRef } from "./git-base.ts"
import { ownersPath, ownersRepositoryPath } from "./map.ts"

/** A hang cap for running the whole owners check, which parses every production file. */
const CHECK_TIMEOUT_MS = 120_000
/**
 * A hang cap for the other tests, which run up to about 30 Git commands one after another. Each
 * takes milliseconds, but on a loaded machine a start can wait seconds for a core, so Bun's 5 s
 * default would time Git rather than check the result.
 */
setDefaultTimeout(60_000)

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** An empty home, so no user configuration reaches the scratch repositories. */
const home = mkdtempSync(join(tmpdir(), "waffle-git-base-home-"))
afterAll(() => rmSync(home, { recursive: true, force: true }))

/**
 * Git's environment for the scratch repositories: no inherited `GIT_*` variable (such as a hook's
 * `GIT_DIR` or `GIT_INDEX_FILE`) and no global or system configuration (such as `merge.ff = only`).
 */
const hermetic: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}

function git(cwd: string, args: readonly string[]): void {
  const identity = ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid"]
  execFileSync("git", identity.concat("-c", "commit.gpgsign=false", args), {
    cwd,
    env: hermetic,
    stdio: "ignore",
  })
}

function revParse(cwd: string, revision: string): string {
  return execFileSync("git", ["rev-parse", revision], {
    cwd,
    env: hermetic,
    encoding: "utf8",
  }).trim()
}

function scratch(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

/** A repository holding the current owners map at `ownersRepositoryPath` on `main`. */
function repositoryWithMap(): { readonly repo: string; readonly owners: string } {
  const repo = scratch("waffle-git-base-")
  const owners = readFileSync(ownersPath, "utf8")
  const map = join(repo, ownersRepositoryPath)
  mkdirSync(dirname(map), { recursive: true })
  writeFileSync(map, owners)
  git(repo, ["init", "--quiet", "--initial-branch=main"])
  git(repo, ["add", "."])
  git(repo, ["commit", "--quiet", "-m", "base"])
  return { repo, owners }
}

function commitFile(repo: string, path: string, content: string, message: string): string {
  writeFileSync(join(repo, path), content)
  git(repo, ["add", "."])
  git(repo, ["commit", "--quiet", "-m", message])
  return revParse(repo, "HEAD")
}

/** An import module that only the moved base declares. */
const LATER = "runtime_later"

/** The current map with one more operation set: a base that gained one. */
function grown(owners: string): string {
  const lines = owners.split("\n")
  const last = lines.findLastIndex((line) => line.startsWith("| `runtime_net` imports"))
  if (last < 0) throw new Error("the owners map has no operation set for this test to copy")
  return lines.toSpliced(last, 0, lines[last]!.replaceAll("runtime_net", LATER)).join("\n")
}

/** A `pull_request` event payload naming `head` as the pull request's head. */
function eventFor(head: string): string {
  const path = join(scratch("waffle-git-base-event-"), "event.json")
  writeFileSync(path, JSON.stringify({ pull_request: { head: { sha: head } } }))
  return path
}

/** What CI names of a pull request's checkout: the merge commit and the pull request's head. */
interface Named {
  readonly merge?: string
  readonly head?: string
}

function pullRequestEnv(repo: string, { merge, head }: Named): NodeJS.ProcessEnv {
  return {
    ...hermetic,
    GIT_DIR: join(repo, ".git"),
    GITHUB_ACTIONS: "true",
    GITHUB_BASE_REF: "main",
    GITHUB_SHA: merge,
    GITHUB_EVENT_PATH: head === undefined ? undefined : eventFor(head),
  }
}

test("other CI runs compare with HEAD", () => {
  expect(resolveBaseRef(".", { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "" })).toBe("HEAD")
})

test("resolveBaseRef forwards the supplied Git environment", () => {
  const repo = scratch("waffle-git-base-")
  const nonGitDir = scratch("waffle-git-base-cwd-")
  writeFileSync(join(repo, "README.md"), "base\n")
  git(repo, ["init", "--quiet"])
  git(repo, ["add", "."])
  git(repo, ["commit", "--quiet", "-m", "base"])
  git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const expected = revParse(repo, "HEAD")
  expect(resolveBaseRef(nonGitDir, { ...hermetic, GIT_DIR: join(repo, ".git") })).toBe(expected)
})

// CI merges the pull request into the base, then the base moves before the check reads it, and
// the new base commit adds an operation set the pull request never saw.
test(
  "a pull request's merge commit compares with the base it was merged into",
  async () => {
    const { repo, owners } = repositoryWithMap()
    const mergedInto = revParse(repo, "HEAD")
    git(repo, ["checkout", "--quiet", "-b", "topic"])
    const head = commitFile(repo, "change.txt", "change\n", "change")
    git(repo, ["checkout", "--quiet", "--detach", mergedInto])
    git(repo, ["merge", "--quiet", "--no-ff", "--no-edit", head])
    const merge = revParse(repo, "HEAD")
    git(repo, ["checkout", "--quiet", "main"])
    const tip = commitFile(repo, ownersRepositoryPath, grown(owners), "grow")
    git(repo, ["update-ref", "refs/remotes/origin/main", tip])
    git(repo, ["checkout", "--quiet", "--detach", merge])

    const env = pullRequestEnv(repo, { merge, head })
    expect(resolveBaseRef(".", env)).toBe(mergedInto)
    const session = createOwnersSession()
    const checked = await checkOwners({ env, session })
    expect(checked.failures).toEqual([])
    const againstTip = await checkOwners({ env, session, baseRef: tip })
    expect(againstTip.failures.filter((line) => line.includes(LATER))).toHaveLength(1)
  },
  CHECK_TIMEOUT_MS,
)

// CI checked out the pull request's head, which itself merged the base into the topic branch,
// and the base moved on after that: HEAD has two parents, but the second is the base, not the
// pull request's head.
test("a head that is not the pull request's merge compares with its merge base", () => {
  const { repo, owners } = repositoryWithMap()
  git(repo, ["checkout", "--quiet", "-b", "topic"])
  const topic = commitFile(repo, "change.txt", "change\n", "change")
  git(repo, ["checkout", "--quiet", "main"])
  const mergedBase = commitFile(repo, ownersRepositoryPath, grown(owners), "grow")
  git(repo, ["checkout", "--quiet", "topic"])
  git(repo, ["merge", "--quiet", "--no-edit", "main"])
  const head = revParse(repo, "HEAD")
  expect(revParse(repo, "HEAD^1")).toBe(topic)
  git(repo, ["checkout", "--quiet", "main"])
  const tip = commitFile(repo, "later.txt", "later\n", "later")
  git(repo, ["update-ref", "refs/remotes/origin/main", tip])
  git(repo, ["checkout", "--quiet", "--detach", head])

  const named: readonly Named[] = [{ merge: tip, head }, { head }, { merge: tip }, {}]
  for (const names of named)
    expect(resolveBaseRef(".", pullRequestEnv(repo, names))).toBe(mergedBase)
})

test("a commit that somebody has found already needs no origin, and CI doesn't read it", () => {
  const { repo } = repositoryWithMap()
  const base = revParse(repo, "HEAD")
  expect(resolveBaseRef(repo, { ...hermetic, [BASE_VARIABLE]: base })).toBe(base)
  expect(resolveBaseRef(repo, { GITHUB_ACTIONS: "true", [BASE_VARIABLE]: base })).toBe("HEAD")
})
