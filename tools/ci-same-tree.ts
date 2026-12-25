/**
 * Finds an earlier run of a pull request that has passed with exactly the files that this run would test. That happens when a
 * pull request builds on another one: once that one is in main, merging main changes the commits and no file.
 *
 * What a run has tested is GitHub's merge of the pull request and its base, which no answer about a run names. So the gate of
 * a full run leaves an artifact with the name of that commit. Everything else comes from GitHub: it signs its merges, and
 * their parents tell which head was merged into what.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const workflowFile = ".github/workflows/ci.yml"
export const recordName = "ci-tested-"
const pullRequest = "pull_request"
const committer = "noreply@github.com"
/** Each costs three requests, and all of them run at the same time. */
const mostRuns = 10
const limitMs = 10_000

interface Run {
  id: number
  path: string
  event: string
  status: string
  conclusion: string | null
  head_branch: string
  head_sha: string
  head_repository: { full_name: string } | null
}
interface Commit {
  tree: { sha: string }
  parents: { sha: string }[]
  message: string
  committer: { email: string }
  verification: { verified: boolean }
}
/** What this run would test. */
export interface Question {
  repository: string
  branch: string
  /** All files, and those of the base. What a run selects to check depends on both. */
  tree: string
  baseTree: string
}
interface PullRequestEvent {
  pull_request?: { draft: boolean; head: { ref: string; repo: { full_name: string } | null } }
}
/** Answers what `GET /repos/OWNER/NAME/` and this path has. */
export type ReadRepository = (path: string) => Promise<unknown>

/** The branch, if this run may rely on an earlier one. Whoever starts all jobs of a run again wants to see them run. */
export function branchOf(event: PullRequestEvent, repository: string, attempt: number) {
  const pull = event.pull_request
  if (!pull || pull.draft || attempt !== 1) return undefined
  return pull.head.repo?.full_name === repository ? pull.head.ref : undefined
}

const mayCount = (run: Run, { repository, branch }: Question): boolean =>
  run.path === workflowFile &&
  run.event === pullRequest &&
  run.status === "completed" &&
  run.conclusion === "success" &&
  run.head_branch === branch &&
  run.head_repository?.full_name === repository

/** Whether `commit` is GitHub's own merge of `head` into its first parent. */
function isTestMerge(commit: Commit, head: string): boolean {
  const [base, merged, ...more] = commit.parents.map(({ sha }) => sha)
  return (
    commit.verification.verified &&
    commit.committer.email === committer &&
    more.length === 0 &&
    merged === head &&
    commit.message === `Merge ${head} into ${base}`
  )
}

async function hasTested(run: Run, question: Question, read: ReadRepository): Promise<boolean> {
  const { artifacts } = (await read(`actions/runs/${run.id}/artifacts?per_page=100`)) as {
    artifacts: { name: string }[]
  }
  const records = artifacts.filter(({ name }) => name.startsWith(recordName))
  const sha = records[0]?.name.slice(recordName.length) ?? ""
  if (records.length !== 1 || !/^[0-9a-f]{40}$/.test(sha)) return false
  const commit = (await read(`git/commits/${sha}`)) as Commit
  if (commit.tree.sha !== question.tree || !isTestMerge(commit, run.head_sha)) return false
  const base = (await read(`git/commits/${commit.parents[0]!.sha}`)) as Commit
  return base.tree.sha === question.baseTree
}

/** The number of the run, or nothing. Whatever can't be found out means that everything has to run. */
export async function testedBefore(
  question: Question,
  read: ReadRepository,
): Promise<number | undefined> {
  const query = new URLSearchParams({
    branch: question.branch,
    event: pullRequest,
    status: "success",
    per_page: String(mostRuns),
  })
  try {
    const { workflow_runs } = (await read(`actions/workflows/ci.yml/runs?${query}`)) as {
      workflow_runs: Run[]
    }
    const runs = workflow_runs.filter((run) => mayCount(run, question))
    const answers = await Promise.all(
      runs.map((run) => hasTested(run, question, read).catch(() => false)),
    )
    return runs[answers.indexOf(true)]?.id
  } catch {
    console.warn("::warning::Could not read the earlier runs. Everything runs.")
    return undefined
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_EVENT_PATH, GITHUB_RUN_ATTEMPT } = process.env
  const repository = GITHUB_REPOSITORY!
  const signal = AbortSignal.timeout(limitMs)
  const read = async (path: string): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
      redirect: "error",
      signal,
    })
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`)
    return response.json()
  }
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH!, "utf8")) as PullRequestEvent
  const branch = branchOf(event, repository, Number(GITHUB_RUN_ATTEMPT))
  const treeOf = (commit: string): string =>
    execFileSync("git", ["rev-parse", "--verify", `${commit}^{tree}`], { encoding: "utf8" }).trim()
  if (branch) {
    const question = { repository, branch, tree: treeOf("HEAD"), baseTree: treeOf("HEAD^1") }
    const run = await testedBefore(question, read)
    if (run) console.log(`tested_by=https://github.com/${repository}/actions/runs/${run}`)
  }
}
