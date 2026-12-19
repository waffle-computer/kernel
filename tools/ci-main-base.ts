import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"

export const pushWorkflow = "ci-main.yml"
export const pushGate = "checks / Complete CI gate"
export const fullMarker = "Full CI verified"

interface Run {
  id: number
  run_attempt: number
  head_sha: string
  path: string
  head_branch: string
  event: string
  status: string
  conclusion: string | null
}

interface Job {
  name: string
  run_id: number
  run_attempt: number
  head_sha: string
  status: string
  conclusion: string | null
  steps: { name: string; status: string; conclusion: string | null }[]
}

type ReadActions = (path: string) => Promise<unknown>

function passed(row: Pick<Run, "status" | "conclusion">) {
  return row.status === "completed" && row.conclusion === "success"
}

async function fullRun(run: Run, read: ReadActions) {
  const path = `runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`
  const { jobs } = (await read(path)) as { jobs: Job[] }
  const gate = jobs.find((job) => job.name === pushGate)
  if (!gate || !passed(gate) || gate.head_sha !== run.head_sha) return false
  if (gate.run_id !== run.id || gate.run_attempt !== run.run_attempt) return false
  return gate.steps.some((step) => step.name === fullMarker && passed(step))
}

/** A bounded history miss costs a full run. Completion order can differ from first-parent order. */
export async function pushBase(parents: readonly string[], read: ReadActions) {
  try {
    const path = `workflows/${pushWorkflow}/runs?branch=main&event=push&status=success&per_page=100`
    const { workflow_runs } = (await read(path)) as { workflow_runs: Run[] }
    const candidates = workflow_runs.filter(
      (run) =>
        run.path === `.github/workflows/${pushWorkflow}` &&
        run.head_branch === "main" &&
        run.event === "push" &&
        passed(run),
    )
    for (const sha of parents) {
      const run = candidates.find((candidate) => candidate.head_sha === sha)
      if (run && (await fullRun(run, read))) return sha
    }
  } catch {
    console.warn("::warning::Could not read main CI history. Selecting all checks.")
  }
  return ""
}

async function readActions(path: string): Promise<unknown> {
  const response = await fetch(
    `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`,
    {
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  )
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`)
  return response.json()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const history = execFileSync("git", ["rev-list", "--first-parent", "--skip=1", "HEAD"], {
    encoding: "utf8",
  })
  const base = await pushBase(history.trim().split("\n"), readActions)
  console.log(`push_base=${base}`)
}
