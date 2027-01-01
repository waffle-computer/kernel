import { YAML } from "bun"
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))

function workflowFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? workflowFiles(path) : [path]
  })
}

test("CI release downloads cannot use public-only setup actions or curl", () => {
  const findings = workflowFiles(join(root, ".github")).flatMap((path) => {
    const text = readFileSync(path, "utf8")
    return text
      .split("\n")
      .flatMap((line, index) =>
        /uses:\s*(?:oven-sh\/setup-bun|actions\/setup-node|mozilla-actions\/sccache-action|bytecodealliance\/actions\/wasmtime\/setup)@/.test(
          line,
        ) || /curl[^\n]*https:\/\/github\.com\/[^\s]+\/releases\/download\//.test(line)
          ? [`${path.slice(root.length)}:${index + 1}: ${line.trim()}`]
          : [],
      )
  })
  expect(findings).toEqual([])
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected mapping")
  return value
}
function steps(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected steps")
  return value.map(record)
}
const workflows = workflowFiles(join(root, ".github/workflows")).map((path) => ({
  path,
  workflow: record(YAML.parse(readFileSync(path, "utf8"))),
}))

const safeActions = new Set([
  "actions/cache",
  "actions/cache/restore",
  "actions/cache/save",
  "actions/checkout",
  "actions/download-artifact",
  "actions/upload-artifact",
  "ShaulLavo/standards/actions/release-publish",
  "ShaulLavo/standards/actions/release-tag",
  "dorny/paths-filter",
  "dtolnay/rust-toolchain",
  "actions/attest",
])

test("new remote CI actions must be audited for implicit release downloads", () => {
  for (const path of workflowFiles(join(root, ".github"))) {
    const source = readFileSync(path, "utf8")
    const actions = source.matchAll(/uses:\s*([^\s@]+)@[^\s]+/g)
    for (const match of actions)
      expect(safeActions.has(match[1] ?? ""), `${path}: ${match[1]}`).toBe(true)
  }
})

function verifyShellDownloads(path: string, list: Record<string, unknown>[]) {
  for (const step of list) {
    if (typeof step.run !== "string") continue
    const expanded = step.run + JSON.stringify(step.env ?? {})
    if (/releases\/download\//.test(expanded)) expect(step.run, path).not.toMatch(/\b(curl|wget)\b/)
  }
}

function verifyJob(path: string, job: Record<string, unknown>) {
  if (!job.steps) return
  const list = steps(job.steps)
  const cache = list.findIndex((step) => step.uses === "./.github/actions/release-downloads")
  const consumers = list.flatMap((step, index) =>
    /^\.\/\.github\/actions\/(setup-tools|program-optimizer)$/.test(String(step.uses))
      ? [index]
      : [],
  )
  if (cache >= 0) {
    const saved = list.at(-1)
    expect(saved?.uses).toBe("./.github/actions/save-release-downloads")
    expect(saved?.if).toBe("success() && env.CI_RELEASE_CACHE_INITIAL != ''")
  }
  for (const index of consumers) {
    expect(cache, `${path}: cache before ${list[index]?.uses}`).toBeGreaterThanOrEqual(0)
    expect(cache).toBeLessThan(index)
  }
  verifyShellDownloads(path, list)
}

test("every download consumer restores release bytes before bootstrap and has a job token", () => {
  for (const { path, workflow } of workflows) {
    expect(record(workflow.env).GITHUB_TOKEN, path).toBe("${{ github.token }}")
    for (const value of Object.values(record(workflow.jobs))) verifyJob(path, record(value))
  }
})

test("local download actions cannot bypass the shared transport with a multiline curl", () => {
  for (const path of workflowFiles(join(root, ".github/actions"))) {
    const action = record(YAML.parse(readFileSync(path, "utf8")))
    verifyShellDownloads(path, steps(record(action.runs).steps))
  }
})

test("release cache saves an asset inventory only when new complete assets arrived", () => {
  const action = record(
    YAML.parse(readFileSync(join(root, ".github/actions/release-downloads/action.yml"), "utf8")),
  )
  const cache = steps(record(action.runs).steps).find((step) =>
    String(step.uses).startsWith("actions/cache/restore@"),
  )
  const inputs = record(cache?.with)
  expect(inputs.path).toBe("${{ runner.temp }}/github-release-assets")
  expect(String(inputs.key)).toContain("${{ github.job }}")
  expect(String(inputs["restore-keys"])).toContain("${{ github.job }}-")
  const saved = record(
    YAML.parse(
      readFileSync(join(root, ".github/actions/save-release-downloads/action.yml"), "utf8"),
    ),
  )
  const save = steps(record(saved.runs).steps).find((step) =>
    String(step.uses).startsWith("actions/cache/save@"),
  )
  expect(save?.if).toBe(
    "steps.inventory.outputs.changed == 'true' && github.ref == 'refs/heads/main'",
  )
  expect(String(record(save?.with).key)).toContain("${{ steps.inventory.outputs.inventory }}")
  expect(String(record(save?.with).key)).not.toMatch(/run_id|run_attempt/)
})

test("indirect native and package downloads enter the shared transport", () => {
  for (const path of [
    "packages/waffle-relay/scripts/stage-server.ts",
    "tools/ci-standards-tools.ts",
    "tools/wasi-libc-install.ts",
  ]) {
    const source = readFileSync(join(root, path), "utf8")
    expect(source, path).toContain("releaseDownload")
    expect(source, path).not.toMatch(
      /await fetch\((?:url|sourceLock\.upstream\.archive)|execFileSync\("curl"/,
    )
  }
  expect(readFileSync(join(root, "tools/wasi-libc-install.ts"), "utf8")).not.toMatch(/\bfetch\(/)
  const libcBuilder = readFileSync(join(root, "packages/waffle/scripts/build-wasi-libc.sh"), "utf8")
  expect(libcBuilder).toContain("wasi-libc-install")
  expect(libcBuilder).not.toMatch(/\bcurl\b/)
  expect(readFileSync(join(root, "tools/ci-standards-tools.ts"), "utf8")).not.toMatch(/\bfetch\(/)
  const ciWorkflow = workflows.find(({ path }) => path.endsWith("/ci.yml"))?.workflow
  const coreSteps = steps(record(record(ciWorkflow?.jobs).core).steps)
  const releaseCacheIndex = coreSteps.findIndex(
    (step) => step.uses === "./.github/actions/release-downloads",
  )
  const installIndex = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const provisionRequiredIndex = coreSteps.findIndex((step) =>
    String(step.run ?? "").includes("tools/ci-standards-tools.ts structure-lint actionlint"),
  )
  const qualityIndex = coreSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/waffle quality",
  )
  const actionlintIndex = coreSteps.findIndex((step) => step.name === "Check GitHub workflows")
  const codequalityStep = coreSteps.find((step) => step.id === "codequality")
  expect(releaseCacheIndex).toBeGreaterThanOrEqual(0)
  expect(provisionRequiredIndex).toBeGreaterThan(installIndex)
  expect(provisionRequiredIndex).toBeLessThan(qualityIndex)
  expect(provisionRequiredIndex).toBeLessThan(actionlintIndex)
  expect(String(codequalityStep?.run ?? "")).toContain("tools/ci-standards-tools.ts cccc")
  for (const path of ["bun.lock", "site/bun.lock"]) {
    const lock = readFileSync(join(root, path), "utf8")
    expect(lock, path).not.toMatch(/https:\/\/github\.com\/[^"\s]+\/releases\/download\//)
  }
})

const ci = record(workflows.find(({ path }) => path.endsWith("/ci.yml"))?.workflow.jobs)
const classify = record(ci.classify)
const [history, install, verify, sameTree, base] = steps(classify.steps)

test("only main history and the pinned standalone CLI can classify a release", () => {
  expect(classify.permissions).toEqual({ contents: "read", actions: "read" })
  expect(classify.outputs).toEqual({
    push_base: "${{ steps.base.outputs.push_base }}",
    fast_path:
      "${{ steps.verify.outcome == 'success' && steps.verify.outputs.fast_path == 'true' && 'true' || 'false' }}",
    tested_by: "${{ steps.same-tree.outputs.tested_by }}",
  })
  expect(steps(classify.steps)).toHaveLength(5)
  // Code of the pull request runs only after the trusted verifier.
  expect(sameTree).toMatchObject({
    id: "same-tree",
    if: "github.event_name == 'pull_request' && steps.history.outcome == 'success' && steps.verify.outputs.fast_path != 'true'",
    "continue-on-error": true,
    run: 'node tools/ci-same-tree.ts >> "$GITHUB_OUTPUT"',
  })
  expect(base).toMatchObject({
    id: "base",
    if: "github.event_name == 'push' && steps.history.outcome == 'success' && steps.verify.outputs.fast_path != 'true'",
    "continue-on-error": true,
    run: 'node tools/ci-main-base.ts >> "$GITHUB_OUTPUT"',
  })
  expect(history?.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/)
  expect(history?.with).toEqual({
    "fetch-depth": "${{ github.event_name == 'push' && 101 || 2 }}",
    "persist-credentials": false,
  })
  expect(history?.if).toBe(
    "github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main' && !github.event.forced)",
  )
  for (const step of [history, install, verify]) expect(step?.["continue-on-error"]).toBe(true)
  const publisher = steps(record(ci["publish-report"]).steps)[0]
  expect(install?.if).toBe(
    "steps.history.outcome == 'success' && (github.event_name != 'pull_request' || github.base_ref == 'main')",
  )
  expect(install?.env).toEqual(publisher?.env)
  expect(install?.run).toBe(publisher?.run)
  expect(verify?.if).toBe("steps.install-standards.outcome == 'success'")
  expect(verify?.env).toEqual({
    STANDARDS_CLI: "${{ runner.temp }}/standards-cli/package/dist/cli.js",
    BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
    PR_HEAD: "${{ github.event.pull_request.head.sha }}",
  })
  const smoke = record(ci["release-smoke"])
  expect(smoke.permissions).toEqual({ contents: "read" })
  expect(steps(smoke.steps).flatMap((step) => step.run ?? [])).toEqual([
    "bun install --frozen-lockfile --ignore-scripts",
    "bun test scripts/runtime-release.test.ts",
  ])
})

test("the classifier requires a single affirmative proof and a successful verifier", () => {
  const valid = JSON.stringify({ verdict: "pass", eligible: true, versionChanged: true })
  const parent = "a".repeat(40)
  const script = `
    git() {
      if [[ "$1" == cat-file ]]; then
        [[ "$*" == "cat-file -e $BASE_SHA^{commit}" ]] || return 1
        [[ "$HAVE_BASE" == true ]]
        return
      fi
      if [[ "$1" == fetch ]]; then
        [[ "$*" == "fetch --no-tags --depth=1 origin $BASE_SHA" ]] || return 1
        fetched=true
        echo "FETCHED" >> "$TRACE_FILE"
        return
      fi
      [[ "$*" == "rev-parse --verify $GITHUB_SHA^1" ]] || return 1
      echo "$PARENT"
    }
    node() {
      expected="$STANDARDS_CLI release verify --ci-proof --repo $GITHUB_REPOSITORY --event $GITHUB_EVENT_NAME --base $BASE_SHA --head $GITHUB_SHA"
      case "$GITHUB_EVENT_NAME" in
        pull_request) expected+=" --pr-head $PR_HEAD" ;;
        push)
          if [[ "$HAVE_BASE" != true ]]; then
            [[ "$fetched" == true ]] || return 1
          fi
          expected+=" --before $BASE_SHA"
          ;;
      esac
      [[ "$*" == "$expected --json" ]] || return 1
      echo "$PROOF"
      return "$STATUS"
    }
    ${String(verify?.run)}
  `
  const runClassifier = (env: Record<string, string>) => {
    const outFile = join(tmpdir(), `classify-out-${crypto.randomUUID()}`)
    const traceFile = join(tmpdir(), `classify-trace-${crypto.randomUUID()}`)
    const runnerTemp = mkdtempSync(join(tmpdir(), "classify-tmp-"))
    try {
      const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
        env: {
          ...process.env,
          GITHUB_OUTPUT: outFile,
          RUNNER_TEMP: runnerTemp,
          TRACE_FILE: traceFile,
          HAVE_BASE: "true",
          STANDARDS_CLI: "/trusted/cli.js",
          GITHUB_REPOSITORY: "owner/project",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_SHA: "b".repeat(40),
          PR_HEAD: "c".repeat(40),
          BASE_SHA: parent,
          PARENT: parent,
          PROOF: valid,
          STATUS: "0",
          ...env,
        },
      })
      const output = existsSync(outFile) ? readFileSync(outFile, "utf8").trim() : ""
      const trace = existsSync(traceFile) ? readFileSync(traceFile, "utf8").trim() : ""
      return {
        ok: result.exitCode === 0 && output === "fast_path=true",
        stdout: result.stdout.toString(),
        fetched: trace.includes("FETCHED"),
      }
    } finally {
      rmSync(outFile, { force: true })
      rmSync(traceFile, { force: true })
      rmSync(runnerTemp, { recursive: true, force: true })
    }
  }
  expect(runClassifier({}).ok).toBe(true)
  // On push when BASE_SHA is already HEAD^1 in shallow history, skip redundant git fetch.
  const cachedPush = runClassifier({ GITHUB_EVENT_NAME: "push", HAVE_BASE: "true" })
  expect(cachedPush.ok).toBe(true)
  expect(cachedPush.fetched).toBe(false)
  // On push when BASE_SHA is missing locally, fetch it before verifying.
  const uncachedPush = runClassifier({ GITHUB_EVENT_NAME: "push", HAVE_BASE: "false" })
  expect(uncachedPush.ok).toBe(true)
  expect(uncachedPush.fetched).toBe(true)
  expect(runClassifier({ GITHUB_EVENT_NAME: "workflow_dispatch" }).ok).toBe(false)
  const failed = runClassifier({
    STATUS: "1",
    PROOF: JSON.stringify({ verdict: "findings", diagnostics: ["extra file changed"] }),
  })
  expect(failed.ok).toBe(false)
  expect(failed.stdout).toContain("extra file changed")
  expect(runClassifier({ PARENT: "" }).ok).toBe(false)
  for (const proof of [
    "",
    "invalid",
    valid + "\n" + valid,
    valid.replace("pass", "findings"),
    valid.replace("true", '"true"'),
    valid.replace('"versionChanged":true', '"versionChanged":false'),
  ])
    expect(runClassifier({ PROOF: proof }).ok, proof).toBe(false)
})
