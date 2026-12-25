import { expect, test } from "bun:test"
import { branchOf, type Question, recordName, testedBefore, workflowFile } from "./ci-same-tree.ts"

const sha = (digit: string): string => digit.repeat(40)
const repository = "waffle-computer/kernel"
const question: Question = { repository, branch: "next", tree: "files", baseTree: "main's files" }
const HEAD = sha("a")
const BASE = sha("b")
const MERGE = sha("c")

const run = {
  id: 7,
  path: workflowFile,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  head_branch: "next",
  head_sha: HEAD,
  head_repository: { full_name: repository },
}
const merge = {
  tree: { sha: question.tree },
  parents: [{ sha: BASE }, { sha: HEAD }],
  message: `Merge ${HEAD} into ${BASE}`,
  committer: { email: "noreply@github.com" },
  verification: { verified: true },
}
const base = { ...merge, tree: { sha: question.baseTree } }

interface Repository {
  readonly runs?: readonly object[]
  readonly artifacts?: readonly string[]
  readonly commits?: Readonly<Record<string, object>>
}
/** What GitHub answers. A path that is not there is an error, as it is there. */
const github =
  ({ runs = [run], artifacts = [`${recordName}${MERGE}`], commits = {} }: Repository = {}) =>
  async (path: string): Promise<unknown> => {
    if (path.startsWith("actions/workflows/ci.yml/runs?")) return { workflow_runs: runs }
    if (path.startsWith(`actions/runs/${run.id}/artifacts?`))
      return { artifacts: artifacts.map((name) => ({ name })) }
    const commit = { [MERGE]: merge, [BASE]: base, ...commits }[path.replace("git/commits/", "")]
    if (!commit) throw new Error(`HTTP 404 for ${path}`)
    return commit
  }
const withMerge = (more: object): Repository => ({ commits: { [MERGE]: { ...merge, ...more } } })

test("a run that has passed with the same files counts", async () => {
  expect(await testedBefore(question, github())).toBe(run.id)
})

test("it asks only for successful runs of this branch", async () => {
  const paths: string[] = []
  const read = github()
  await testedBefore({ ...question, branch: "a/b&c" }, (path) => {
    paths.push(path)
    return read(path)
  })
  const query = new URL(paths[0]!, "https://api.github.com").searchParams
  expect(Object.fromEntries(query)).toMatchObject({
    branch: "a/b&c",
    event: "pull_request",
    status: "success",
  })
})

const otherRuns: Readonly<Record<string, object>> = {
  "a failed run": { conclusion: "failure" },
  "a cancelled run": { conclusion: "cancelled" },
  "a run that has not ended": { status: "in_progress", conclusion: null },
  "a run of a fork": { head_repository: { full_name: "somebody/kernel" } },
  "a run whose fork is gone": { head_repository: null },
  "a run of another branch": { head_branch: "other" },
  "a run of another workflow": { path: ".github/workflows/release.yml" },
  "a run that somebody started by hand": { event: "workflow_dispatch" },
  "a run of another head than the one that was merged": { head_sha: sha("d") },
}
for (const [what, more] of Object.entries(otherRuns))
  test(`${what} doesn't count`, async () => {
    expect(await testedBefore(question, github({ runs: [{ ...run, ...more }] }))).toBeUndefined()
  })

const otherRepositories: Readonly<Record<string, Repository>> = {
  "other files": withMerge({ tree: { sha: "other files" } }),
  "the same files on another base": {
    commits: { [BASE]: { ...base, tree: { sha: "other files" } } },
  },
  "a merge that GitHub has not signed": withMerge({ verification: { verified: false } }),
  "a merge that somebody else has signed": withMerge({ committer: { email: "a@example.org" } }),
  "a signed commit that is no test merge": withMerge({ message: "Merge branch 'next' into main" }),
  "a commit with one parent": withMerge({ parents: [{ sha: BASE }] }),
  "a merge of three": withMerge({ parents: merge.parents.concat({ sha: sha("e") }) }),
  "no record, as after a run that relied on another one or was a draft": {
    artifacts: ["standards-report-1"],
  },
  "two records": { artifacts: [`${recordName}${MERGE}`, `${recordName}${sha("d")}`] },
  "a record that names no commit": { artifacts: [`${recordName}../../pulls/1`] },
  "a commit that is gone": { artifacts: [`${recordName}${sha("f")}`] },
}
for (const [what, more] of Object.entries(otherRepositories))
  test(`${what}: everything runs`, async () => {
    expect(await testedBefore(question, github(more))).toBeUndefined()
  })

test("an earlier run counts when the last one doesn't", async () => {
  const last = { ...run, id: 8 }
  expect(await testedBefore(question, github({ runs: [last, run] }))).toBe(run.id)
})

test("without an answer everything runs", async () => {
  const unavailable = async (): Promise<never> => {
    throw new Error("API unavailable")
  }
  expect(await testedBefore(question, unavailable)).toBeUndefined()
  expect(await testedBefore(question, async () => ({ message: "Not Found" }))).toBeUndefined()
})

test("a draft, a fork, a repeated run and what is no pull request rely on nothing", () => {
  const pull = { draft: false, head: { ref: "next", repo: { full_name: repository } } }
  const fork = { ...pull.head, repo: { full_name: "somebody/kernel" } }
  expect(branchOf({ pull_request: pull }, repository, 1)).toBe("next")
  expect(branchOf({ pull_request: pull }, repository, 2)).toBeUndefined()
  expect(branchOf({ pull_request: { ...pull, draft: true } }, repository, 1)).toBeUndefined()
  expect(branchOf({ pull_request: { ...pull, head: fork } }, repository, 1)).toBeUndefined()
  const gone = { ...pull.head, repo: null }
  expect(branchOf({ pull_request: { ...pull, head: gone } }, repository, 1)).toBeUndefined()
  expect(branchOf({}, repository, 1)).toBeUndefined()
})
