import { YAML } from "bun"
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fullMarker, pushBase, pushGate, pushWorkflow } from "./ci-main-base.ts"

const file = `.github/workflows/${pushWorkflow}`
const workflow = YAML.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")) as {
  on: unknown
  jobs: {
    route: { steps: { id: string; run: string }[]; outputs: unknown }
    checks: { uses: string; needs: string; concurrency: unknown }
  }
}

const passed = { status: "completed", conclusion: "success" }
const push = (head_sha: string, id = 1) => ({
  ...passed,
  head_sha,
  id,
  run_attempt: 1,
  path: file,
  head_branch: "main",
  event: "push",
})

function history(runs: ReturnType<typeof push>[], smoke = "", attempt = 1) {
  return async (path: string) => {
    if (
      path === `workflows/${pushWorkflow}/runs?branch=main&event=push&status=success&per_page=100`
    )
      return { workflow_runs: runs }
    const run = runs.find(
      (row) => path === `runs/${row.id}/attempts/${row.run_attempt}/jobs?per_page=100`,
    )
    if (!run) throw new Error("Unexpected jobs request")
    const conclusion = run.head_sha === smoke ? "skipped" : "success"
    const steps = [{ ...passed, name: fullMarker, conclusion }]
    return { jobs: [{ ...run, name: pushGate, run_id: run.id, run_attempt: attempt, steps }] }
  }
}

test("main CI starts after the nearest full first-parent pass, regardless of queue order", async () => {
  const runs = history([push("future", 4), push("old", 1), push("base", 2)])
  for (const gap of [[], ["replaced"], ["third", "second", "first"]])
    expect(await pushBase(gap.concat("base", "old"), runs)).toBe("base")
  const ignored = [
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { status: "in_progress" },
    { path: ".github/workflows/ci.yml" },
    { event: "workflow_dispatch" },
    { head_branch: "feature" },
  ]
  for (const fields of ignored) {
    const read = history([{ ...push("other", 2), ...fields }, push("base")])
    expect(await pushBase(["other", "base"], read)).toBe("base")
  }
})

test("a release smoke cannot advance the base, a matching full rerun can", async () => {
  const parents = ["release", "parent"]
  const runs = [push("release", 2), push("parent")]
  expect(await pushBase(parents, history(runs, "release"))).toBe("parent")
  expect(await pushBase(parents, history(runs))).toBe("release")
  const rerun = [{ ...push("parent"), run_attempt: 2 }]
  expect(await pushBase(parents, history(rerun))).toBe("")
  expect(await pushBase(parents, history(rerun, "", 2))).toBe("parent")
})

test("no full ancestor or an unavailable API selects every check", async () => {
  expect(await pushBase(["parent"], history([]))).toBe("")
  expect(await pushBase(["parent"], history([push("sibling")]))).toBe("")
  const unavailable = async () => {
    throw new Error("API unavailable")
  }
  expect(await pushBase(["parent"], unavailable)).toBe("")
})

test("only proven ordinary pushes share a non-preempting group", () => {
  const { route, checks } = workflow.jobs
  expect(workflow.on).toEqual({ push: { branches: ["main"] } })
  expect(route.outputs).toEqual({ ordinary: "${{ steps.versions.outputs.ordinary }}" })
  expect(checks.needs).toBe("route")
  expect(checks.uses).toBe("./.github/workflows/ci.yml")
  expect(checks.concurrency).toEqual({
    group:
      "${{ needs.route.outputs.ordinary == 'true' && github.run_attempt == 1 && 'ci-main' || format('ci-push-{0}', github.run_id) }}",
    "cancel-in-progress": false,
  })
})

test("version changes bypass the queue regardless of commit title", () => {
  const script = workflow.jobs.route.steps.find((step) => step.id === "versions")!.run
  const cwd = mkdtempSync(join(tmpdir(), "waffle-main-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  const commit = (title: string, runtime: string, relay: string) => {
    writeFileSync(join(cwd, "packages/waffle/package.json"), JSON.stringify({ version: runtime }))
    writeFileSync(
      join(cwd, "packages/waffle-relay/package.json"),
      JSON.stringify({ version: relay }),
    )
    git("add", "packages")
    git(
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.org",
      "commit",
      "--allow-empty",
      "-m",
      title,
    )
    return git("rev-parse", "HEAD")
  }
  const ordinary = (before: string) => {
    const output = join(cwd, "output")
    writeFileSync(output, "")
    execFileSync("bash", ["-c", script], {
      cwd,
      env: { ...process.env, BEFORE: before, GITHUB_OUTPUT: output },
    })
    return readFileSync(output, "utf8").trim() === "ordinary=true"
  }
  try {
    git("init", "-q")
    mkdirSync(join(cwd, "packages/waffle"), { recursive: true })
    mkdirSync(join(cwd, "packages/waffle-relay"))
    const first = commit("initial", "1", "1")
    const next = commit("Release runtime", "1", "1")
    expect(ordinary(first)).toBe(true)
    const release = commit("unexpected title", "2", "1")
    expect(ordinary(next)).toBe(false)
    commit("another title", "2", "2")
    expect(ordinary(release)).toBe(false)
    expect(ordinary(first)).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
