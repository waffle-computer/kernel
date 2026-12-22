import { Glob, YAML } from "bun"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  HostCwd,
  NODE_HOST_CASES,
  NODE_HOST_LIBC_CASES,
  NODE_HOST_LIBC_FIXTURES,
} from "../tests/node-host/cases.ts"
import "../scripts/wafflify-ci.test.ts"
import { fullMarker, pushGate, pushWorkflow } from "../../../tools/ci-main-base.ts"
import { RUST_SDK_SUITES } from "../../../tools/rust-sdk/install.ts"
import { workerOracleFixtureArgs } from "./test-wasi-libc.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected a workflow mapping")
  return value
}

const workflow = record(
  YAML.parse(readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8")),
)
const jobs = record(workflow.jobs)
const classify = record(jobs.classify)
const releaseSmoke = record(jobs["release-smoke"])
const core = record(jobs.core)
const programSmokeJob = record(jobs["program-smoke"])
const browserParallelJob = record(jobs["browser-parallel"])
const browserWebkitJob = record(jobs["browser-webkit"])
const rustSdkJob = record(jobs["rust-sdk"])
const gate = record(jobs.gate)
const publishReport = record(jobs["publish-report"])
const relayServer = record(jobs["relay-server"])
const wafflifyJob = record(jobs.wafflify)
const sharedArtifacts = record(jobs.artifacts)
const packageTestsStepName = "Run package tests"
if (!Array.isArray(sharedArtifacts.steps)) throw new Error("expected artifacts steps")
if (!Array.isArray(core.steps)) throw new Error("expected core steps")
if (!Array.isArray(programSmokeJob.steps)) throw new Error("expected program-smoke steps")
if (!Array.isArray(browserParallelJob.steps)) throw new Error("expected browser-parallel steps")
if (!Array.isArray(browserWebkitJob.steps)) throw new Error("expected browser-webkit steps")
if (!Array.isArray(rustSdkJob.steps)) throw new Error("expected rust-sdk steps")
if (!Array.isArray(relayServer.steps)) throw new Error("expected relay-server steps")
if (!Array.isArray(wafflifyJob.steps)) throw new Error("expected wafflify steps")
if (!Array.isArray(gate.steps)) throw new Error("expected gate steps")
if (!Array.isArray(publishReport.steps)) throw new Error("expected publish-report steps")
const artifactSteps = sharedArtifacts.steps.map(record)
const coreSteps = core.steps.map(record)
const programSmokeSteps = programSmokeJob.steps.map(record)
const browserParallelSteps = browserParallelJob.steps.map(record)
const browserWebkitSteps = browserWebkitJob.steps.map(record)
const rustSdkSteps = rustSdkJob.steps.map(record)
const serverSteps = relayServer.steps.map(record)
const wafflifySteps = wafflifyJob.steps.map(record)
const gateSteps = gate.steps.map(record)
const publishReportSteps = publishReport.steps.map(record)
const paths = artifactSteps.find((step) => step.id === "paths")
const select = artifactSteps.find((step) => step.id === "select")
const filters = record(YAML.parse(String(record(paths?.with).filters)))

/** A filter's patterns; paths-filter flattens the lists a filter includes by YAML alias. */
function filterPatterns(name: string): string[] {
  const patterns: unknown = filters[name]
  if (!Array.isArray(patterns)) throw new Error(`expected ${name} path patterns`)
  const flat: unknown[] = patterns.flat()
  if (!flat.every((pattern) => typeof pattern === "string"))
    throw new Error(`expected ${name} path patterns`)
  return flat as string[]
}

function selected(name: string, path: string): boolean {
  return filterPatterns(name).some((pattern) => new Glob(pattern).match(path))
}

/** A workflow field's string value; an absent or non-string field reads as empty. */
function stringField(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function artifactStep(steps: readonly Record<string, unknown>[], path: string) {
  const step = steps.find(
    (step) => step.uses === "actions/upload-artifact@v4" && record(step.with).path === path,
  )
  if (!step) throw new Error(`expected artifact upload for ${path}`)
  return step
}

test("CI runs core, program-smoke, browser shards, rust-sdk, relay-server and wafflify in parallel after shared artifacts, behind one Complete CI gate", () => {
  expect(Object.keys(jobs)).toEqual([
    "classify",
    "release-smoke",
    "artifacts",
    "core",
    "program-smoke",
    "browser-parallel",
    "browser-webkit",
    "rust-sdk",
    "relay-server",
    "wafflify",
    "gate",
    "publish-report",
  ])
  for (const job of [
    classify,
    releaseSmoke,
    sharedArtifacts,
    core,
    programSmokeJob,
    browserParallelJob,
    browserWebkitJob,
    rustSdkJob,
    relayServer,
    wafflifyJob,
    gate,
    publishReport,
  ])
    expect(job["runs-on"]).toBe("ubuntu-24.04")
  expect(classify.needs).toBeUndefined()
  expect(sharedArtifacts.needs).toBe("classify")
  expect(releaseSmoke.needs).toBe("classify")
  expect(releaseSmoke.if).toBe("needs.classify.outputs.fast_path == 'true'")
  expect(core.needs).toEqual(["classify", "artifacts"])
  expect(programSmokeJob.needs).toBe("artifacts")
  expect(browserParallelJob.needs).toBe("artifacts")
  expect(browserWebkitJob.needs).toBe("artifacts")
  expect(rustSdkJob.needs).toBe("artifacts")
  expect(relayServer.needs).toBe("artifacts")
  expect(wafflifyJob.needs).toBe("artifacts")
  expect(gate.name).toBe("Complete CI gate")
  expect(gate.needs).toEqual([
    "classify",
    "release-smoke",
    "artifacts",
    "core",
    "program-smoke",
    "browser-parallel",
    "browser-webkit",
    "rust-sdk",
    "relay-server",
    "wafflify",
  ])
  expect(gate.if).toBe("always()")
  const readyGuard = "github.event_name != 'pull_request' || !github.event.pull_request.draft"
  expect(classify.if).toBe(readyGuard)
  expect(sharedArtifacts.if).toBe(`(${readyGuard}) && needs.classify.outputs.fast_path != 'true'`)
  expect(core.if).toBe(readyGuard)
  expect(programSmokeJob.if).toBe(
    `(${readyGuard}) && needs.artifacts.outputs.program_sdk == 'true'`,
  )
  expect(browserParallelJob.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.browser == 'true'`)
  expect(browserWebkitJob.if).toBe(
    `(${readyGuard}) && needs.artifacts.outputs.libc_or_browser == 'true'`,
  )
  expect(rustSdkJob.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.libc == 'true'`)
  expect(relayServer.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.relay_server == 'true'`)
  expect(wafflifyJob.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.wafflify == 'true'`)
  expect(gateSteps[0]?.name).toBe("Require a ready PR")
  expect(gateSteps[0]?.if).toBe(
    "github.event_name == 'pull_request' && github.event.pull_request.draft",
  )
  const gateCheck = gateSteps.find((step) => step.name === "Require complete CI gates")
  expect(gateCheck?.if).toBe(`always() && (${readyGuard})`)
  expect(gateCheck?.id).toBe("required")
  expect(gateCheck?.env).toMatchObject({
    CLASSIFY: "${{ needs.classify.result }}",
    FAST_PATH: "${{ needs.classify.outputs.fast_path }}",
    RELEASE_SMOKE: "${{ needs.release-smoke.result }}",
  })
  const config = record(
    Bun.JSONC.parse(readFileSync(new URL("../../../standards.json", import.meta.url), "utf8")),
  )
  const policy = record(record(config.release).ci)
  expect(policy.workflow).toBe(`.github/workflows/${pushWorkflow}`)
  expect(policy.requiredJob).toBe(`checks / ${gate.name}`)
  expect(policy.requiredJob).toBe(pushGate)
  expect(policy.fullRunStep).toBe(fullMarker)
  expect(gateSteps.at(-1)).toMatchObject({
    name: policy.fullRunStep,
    if: "needs.classify.outputs.fast_path != 'true' && success() && steps.required.outcome == 'success'",
  })
  const gateCommand = ["bash", "-eo", "pipefail", "-c", String(gateCheck?.run)]
  const allFalseFlags: Record<string, string> = {
    NETWORK_BUILT: "false",
    RELAY: "false",
    RELAY_SERVER_SELECTED: "false",
    WAFFLIFY_SELECTED: "false",
    NETWORK: "false",
    BROWSER_SELECTED: "false",
    LIBC: "false",
    NODE_HOST: "false",
    LIBC_OR_BROWSER: "false",
    NEED_BROWSER_WASI_SDK: "false",
    PROGRAM_SDK: "false",
    SITE_SELECTED: "false",
    SIMULATOR: "false",
  }
  const allTrueFlags = Object.fromEntries(Object.keys(allFalseFlags).map((key) => [key, "true"]))
  const runGate = (overrides: Record<string, string>, baseFlags = allTrueFlags) =>
    Bun.spawnSync(gateCommand, {
      env: {
        ...process.env,
        CLASSIFY: "success",
        FAST_PATH: "false",
        RELEASE_SMOKE: "skipped",
        ARTIFACTS: "success",
        PATHS_OUTCOME: "success",
        SELECTION_VALID: "true",
        RUNTIME_ARCHIVE: "waffle-os-runtime-0.0.0.tgz",
        CORE: "success",
        PROGRAM_SMOKE: "success",
        BROWSER_PARALLEL: "success",
        BROWSER_WEBKIT: "success",
        RUST_SDK: "success",
        RELAY_SERVER: "success",
        WAFFLIFY: "success",
        ...baseFlags,
        ...overrides,
      },
    }).exitCode
  const allSkippedJobs = {
    PROGRAM_SMOKE: "skipped",
    BROWSER_PARALLEL: "skipped",
    BROWSER_WEBKIT: "skipped",
    RUST_SDK: "skipped",
    RELAY_SERVER: "skipped",
    WAFFLIFY: "skipped",
  }
  // Valid routes: full run, docs-only, sdk-only, libc-only, relay-only, wafflify-only.
  expect(runGate({})).toBe(0)
  expect(runGate(allSkippedJobs, allFalseFlags)).toBe(0)
  const sdkOnly = { ...allSkippedJobs, PROGRAM_SMOKE: "success", PROGRAM_SDK: "true" }
  expect(runGate(sdkOnly, allFalseFlags)).toBe(0)
  expect(runGate({ ...sdkOnly, PROGRAM_SMOKE: "skipped" }, allFalseFlags)).toBe(1)
  expect(
    runGate(
      {
        ...allSkippedJobs,
        BROWSER_WEBKIT: "success",
        RUST_SDK: "success",
        LIBC: "true",
        LIBC_OR_BROWSER: "true",
        NEED_BROWSER_WASI_SDK: "true",
      },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate(
      {
        ...allSkippedJobs,
        RELAY_SERVER: "success",
        RELAY: "true",
        RELAY_SERVER_SELECTED: "true",
      },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate({ ...allSkippedJobs, WAFFLIFY: "success", WAFFLIFY_SELECTED: "true" }, allFalseFlags),
  ).toBe(0)
  const fast = {
    ...allSkippedJobs,
    FAST_PATH: "true",
    RELEASE_SMOKE: "success",
    ARTIFACTS: "skipped",
    CORE: "skipped",
    SELECTION_VALID: "",
  }
  expect(runGate(fast)).toBe(0)
  for (const bad of ["failure", "skipped", "cancelled", ""]) {
    expect(runGate({ ...fast, RELEASE_SMOKE: bad })).toBe(1)
    expect(runGate({ ...fast, CLASSIFY: bad })).toBe(1)
  }
  for (const bad of ["", "maybe"]) expect(runGate({ FAST_PATH: bad })).toBe(1)
  expect(runGate({ RELEASE_SMOKE: "success" })).toBe(1)

  // Always-required invariants fail closed.
  for (const field of ["CLASSIFY", "ARTIFACTS", "PATHS_OUTCOME", "CORE"])
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(runGate({ [field]: bad }), `${field}=${bad}`).toBe(1)
  for (const bad of ["false", "", "maybe"])
    expect(runGate({ SELECTION_VALID: bad }), `SELECTION_VALID=${bad}`).toBe(1)
  expect(runGate({ RUNTIME_ARCHIVE: "" })).toBe(1)
  // Missing or malformed leaf outputs fail closed.
  for (const leaf of ["LIBC", "NETWORK", "RELAY", "PROGRAM_SDK", "SITE_SELECTED"])
    for (const bad of ["", "maybe"]) expect(runGate({ [leaf]: bad }), `${leaf}=${bad}`).toBe(1)
  // Derived flags must match the leaf flags received across the job boundary.
  expect(
    runGate(
      { ...allSkippedJobs, BROWSER_WEBKIT: "success", LIBC_OR_BROWSER: "true" },
      allFalseFlags,
    ),
  ).toBe(1)
  // Conditional jobs must succeed when selected, skip when unselected, and reject invalid flags.
  for (const [resultField, flagField] of [
    ["PROGRAM_SMOKE", "PROGRAM_SDK"],
    ["BROWSER_PARALLEL", "BROWSER_SELECTED"],
    ["BROWSER_WEBKIT", "LIBC_OR_BROWSER"],
    ["RUST_SDK", "LIBC"],
    ["RELAY_SERVER", "RELAY_SERVER_SELECTED"],
    ["WAFFLIFY", "WAFFLIFY_SELECTED"],
  ] as const) {
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(runGate({ [resultField]: bad }), `${flagField}=true ${resultField}=${bad}`).toBe(1)
    for (const bad of ["success", "failure", "cancelled", ""])
      expect(
        runGate({ ...allSkippedJobs, [resultField]: bad }, allFalseFlags),
        `${flagField}=false ${resultField}=${bad}`,
      ).toBe(1)
    for (const badFlag of ["", "maybe"])
      expect(runGate({ [flagField]: badFlag }), `${flagField}=${badFlag}`).toBe(1)
  }
  // Single-owner selection lives only in artifacts.
  expect(artifactSteps.filter((step) => step.uses === "dorny/paths-filter@v3")).toHaveLength(1)
  for (const [label, steps] of [
    ["core", coreSteps],
    ["program-smoke", programSmokeSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["rust-sdk", rustSdkSteps],
    ["relay-server", serverSteps],
    ["wafflify", wafflifySteps],
    ["gate", gateSteps],
    ["publish-report", publishReportSteps],
  ] as const) {
    expect(
      steps.filter((step) => step.uses === "dorny/paths-filter@v3"),
      label,
    ).toHaveLength(0)
  }
  expect(coreSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(programSmokeSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(browserParallelSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(browserWebkitSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(rustSdkSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(serverSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(wafflifySteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(gateSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(0)
  expect(publishReportSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(0)
  expect(paths?.["continue-on-error"]).toBe(true)
  expect(artifactSteps.indexOf(record(paths))).toBeLessThan(artifactSteps.indexOf(record(select)))
  // Every artifacts output maps to its matching producer expression, is emitted, and is checked by gate.
  const rawWorkflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  )
  const artifactOutputs = record(sharedArtifacts.outputs)
  const declaredOutputs = new Set(Object.keys(artifactOutputs))
  const explicitOutputs: Record<string, string> = {
    paths_outcome: "${{ steps.paths.outcome }}",
    network_built: "${{ steps.network-artifact.outputs.cache-hit != 'true' }}",
    runtime_archive: "${{ steps.pack.outputs.archive }}",
  }
  for (const [name, expr] of Object.entries(artifactOutputs)) {
    expect(expr, name).toBe(explicitOutputs[name] ?? `\${{ steps.select.outputs.${name} }}`)
  }
  const referencedOutputs = new Set(
    Array.from(rawWorkflow.matchAll(/needs\.artifacts\.outputs\.([a-z0-9_]+)/g), (m) => m[1]!),
  )
  expect(Array.from(referencedOutputs).filter((name) => !declaredOutputs.has(name))).toEqual([])
  expect(Array.from(declaredOutputs).filter((name) => !referencedOutputs.has(name))).toEqual([])
  const gateEnvOutputs = new Set(
    Object.values(record(gateCheck?.env))
      .map((value) => String(value).match(/needs\.artifacts\.outputs\.([a-z0-9_]+)/)?.[1])
      .filter((name): name is string => Boolean(name)),
  )
  expect(Array.from(declaredOutputs).filter((name) => !gateEnvOutputs.has(name))).toEqual([])
  const emittedOutputs = new Set(
    Array.from(String(select?.run).matchAll(/echo "([a-z0-9_]+)=/g), (m) => m[1]!),
  )
  expect(
    Array.from(declaredOutputs).filter(
      (name) => !Object.hasOwn(explicitOutputs, name) && !emittedOutputs.has(name),
    ),
  ).toEqual([])
  for (const value of Object.values(record(select?.env))) {
    const match = String(value).match(/steps\.paths\.outputs\.([a-z0-9_]+)/)
    if (match) expect(filters[match[1]!], match[1]!).toBeDefined()
  }
})

test("browser shards prepare Playwright and gate compiled fixtures on the selected workloads", () => {
  // Playwright and shared runtime preparation run unconditionally inside each gated browser shard.
  for (const [label, steps] of [
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
  ] as const) {
    const named = (name: string) => steps.find((step) => step.name === name)
    const playwrightSteps = [record(named("Resolve the Playwright browser cache key"))].concat(
      steps.filter((step) => isRecord(step.with) && step.with.path === "~/.cache/ms-playwright"),
      steps.filter((step) => step.uses === "./.github/actions/playwright-browsers"),
    )
    expect(playwrightSteps, label).toHaveLength(3)
    for (const step of playwrightSteps)
      expect(step.if, `${label}: ${String(step.name ?? step.uses)}`).toBeUndefined()
    expect(steps.map((step) => step.run).filter(Boolean), label).toContain(
      "bun run prepare:package",
    )
  }
  const libcOrBrowser = "needs.artifacts.outputs.libc_or_browser == 'true'"
  const browserSdk = "needs.artifacts.outputs.need_browser_wasi_sdk == 'true'"
  const fixturePredicates: Record<string, string> = {
    sdk: browserSdk,
    "Install pinned wasi-sdk 35": `${browserSdk} && steps.sdk.outputs.cache-hit != 'true'`,
    wasmtime: libcOrBrowser,
    "Add cached Wasmtime to PATH": libcOrBrowser,
    "group-fixture": libcOrBrowser,
    "gpu-fixture": libcOrBrowser,
    "Test the wasm32 source sentinel with the pinned SDK": libcOrBrowser,
    "Build the memory group fixture once": `${libcOrBrowser} && steps.group-fixture.outputs.cache-hit != 'true'`,
    "Verify the memory group fixture": libcOrBrowser,
    "Build the compiled GPU guest once": `${libcOrBrowser} && steps.gpu-fixture.outputs.cache-hit != 'true'`,
    "Verify the compiled GPU guest": libcOrBrowser,
    "Test the compiled GPU fixture without rebuilding it": libcOrBrowser,
  }
  for (const [key, predicate] of Object.entries(fixturePredicates)) {
    const matches = browserWebkitSteps.filter((step) => step.name === key || step.id === key)
    expect(matches, key).toHaveLength(1)
    expect(matches[0]?.if, key).toBe(predicate)
  }
  expect(
    browserWebkitSteps.find((step) => step.uses === "./.github/actions/setup-wasmtime")?.if,
  ).toBe(`${libcOrBrowser} && steps.wasmtime.outputs.cache-hit != 'true'`)
})

function runCentralSelect(env: Record<string, string>): Record<string, string> {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-ci-select-"))
  const out = join(scratch, "output")
  try {
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(select?.run)], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: out,
        EVENT_NAME: "pull_request",
        PATHS_OUTCOME: "success",
        P_RELAY: "false",
        P_RELAY_SERVER: "false",
        P_WAFFLIFY: "false",
        P_NETWORK: "false",
        P_BROWSER: "false",
        P_LIBC: "false",
        P_NODE_HOST: "false",
        P_PROGRAM_SDK: "false",
        P_OUTSIDE_SDK_PROOF: "true",
        P_PROGRAMS: "false",
        P_COREUTILS: "false",
        P_CHECKSUMS: "false",
        P_SED: "false",
        P_FINDUTILS: "false",
        P_SEARCH: "false",
        P_FAMILY_ACCEPTANCE: "false",
        P_DIFFUTILS: "false",
        P_JQ: "false",
        P_AWK: "false",
        P_TAR: "false",
        P_GIT_WASI: "false",
        P_PYTHON_BROWSER: "false",
        P_SITE: "false",
        P_SIMULATOR: "false",
        ...env,
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return Object.fromEntries(
      readFileSync(out, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("browser shard selection runs browser-webkit for libc-only, and both for browser changes", () => {
  const docsOnly = runCentralSelect({})
  expect({
    browser: docsOnly.browser,
    libc: docsOnly.libc,
    libc_or_browser: docsOnly.libc_or_browser,
    need_browser_wasi_sdk: docsOnly.need_browser_wasi_sdk,
  }).toEqual({
    browser: "false",
    libc: "false",
    libc_or_browser: "false",
    need_browser_wasi_sdk: "false",
  })
  // The libc gate runs its fixture in all three engines, so browser-webkit runs and browser-parallel skips.
  const libcOnly = runCentralSelect({ P_LIBC: "true" })
  expect({
    browser: libcOnly.browser,
    libc: libcOnly.libc,
    libc_or_browser: libcOnly.libc_or_browser,
    need_browser_wasi_sdk: libcOnly.need_browser_wasi_sdk,
  }).toEqual({
    browser: "false",
    libc: "true",
    libc_or_browser: "true",
    need_browser_wasi_sdk: "true",
  })
  const browserOnly = runCentralSelect({ P_BROWSER: "true" })
  expect(browserOnly.browser).toBe("true")
  expect(browserOnly.libc_or_browser).toBe("true")
})

test("main path filters and codequality share one checked-out push base", () => {
  expect(record(workflow.on).push).toBeUndefined()
  expect(record(workflow.on).workflow_call).toBeNull()
  expect(record(artifactSteps[0]?.with)["fetch-depth"]).toBe(
    "${{ github.event_name == 'push' && 101 || 1 }}",
  )
  expect(record(paths?.with)).toMatchObject({
    base: "${{ needs.classify.outputs.push_base || github.sha }}",
    ref: "${{ github.sha }}",
  })
  const quality = coreSteps.find((step) => step.id === "codequality")
  for (const step of [select, quality])
    expect(record(step?.env).PUSH_BASE_SHA).toBe("${{ needs.classify.outputs.push_base }}")
  expect(record(coreSteps[0]?.with)["fetch-depth"]).toBe(0)
  for (const name of Object.keys(filters))
    expect(selected(name, `.github/workflows/${pushWorkflow}`), name).toBe(true)
  const push = runCentralSelect({
    EVENT_NAME: "push",
    PUSH_BASE_SHA: "a".repeat(40),
    P_LIBC: "true",
  })
  expect(push.libc).toBe("true")
  expect(push.site).toBe("false")
})

test("selection step resolves path filters, workflow dispatch and filter-failure fallbacks", () => {
  const docsOnly = runCentralSelect({})
  expect(docsOnly.selection_valid).toBe("true")
  expect(docsOnly.relay).toBe("false")
  expect(docsOnly.relay_server).toBe("false")
  expect(docsOnly.program_sdk).toBe("false")
  expect(docsOnly.browser).toBe("false")
  expect(docsOnly.libc_or_browser).toBe("false")

  const sdkOnly = runCentralSelect({ P_PROGRAM_SDK: "true" })
  expect(sdkOnly.program_sdk).toBe("true")
  expect(sdkOnly.browser).toBe("false")
  expect(sdkOnly.relay_server).toBe("false")

  const browserOnly = runCentralSelect({ P_BROWSER: "true" })
  expect(browserOnly.browser).toBe("true")
  expect(browserOnly.libc).toBe("false")
  expect(browserOnly.libc_or_browser).toBe("true")
  expect(browserOnly.need_browser_wasi_sdk).toBe("true")

  const relayOnly = runCentralSelect({ P_RELAY: "true", P_RELAY_SERVER: "true" })
  expect(relayOnly.relay).toBe("true")
  expect(relayOnly.relay_server).toBe("true")
  expect(relayOnly.browser).toBe("false")

  const wafflifyOnly = runCentralSelect({ P_WAFFLIFY: "true" })
  expect(wafflifyOnly.wafflify).toBe("true")
  expect(wafflifyOnly.relay_server).toBe("false")
  expect(docsOnly.wafflify).toBe("false")

  const siteOnly = runCentralSelect({ P_SITE: "true" })
  expect(siteOnly.site).toBe("true")
  expect(siteOnly.browser).toBe("false")
  expect(docsOnly.site).toBe("false")
  expect(browserOnly.site).toBe("false")

  // Missing or empty filter outputs fail closed instead of silently skipping checks.
  expect(runCentralSelect({ P_PROGRAM_SDK: "" }).program_sdk).toBe("true")
  expect(runCentralSelect({ P_RELAY_SERVER: "" }).relay_server).toBe("true")
  expect(runCentralSelect({ P_WAFFLIFY: "" }).wafflify).toBe("true")
  expect(runCentralSelect({ P_BROWSER: "" }).browser).toBe("true")
  expect(runCentralSelect({ P_SITE: "" }).site).toBe("true")

  const fallbacks: readonly Record<string, string>[] = [
    { EVENT_NAME: "workflow_dispatch" },
    { EVENT_NAME: "push", PUSH_BASE_SHA: "" },
    { PATHS_OUTCOME: "failure" },
  ]
  for (const fallbackEnv of fallbacks) {
    const all = runCentralSelect(fallbackEnv)
    for (const key of [
      "selection_valid",
      "relay",
      "relay_server",
      "wafflify",
      "network",
      "browser",
      "libc",
      "node_host",
      "libc_or_browser",
      "need_browser_wasi_sdk",
      "program_sdk",
      "site",
      "simulator",
    ])
      expect(all[key], `${JSON.stringify(fallbackEnv)}: ${key}`).toBe("true")
  }
})

test("continuation preparation and matrix inputs select the libc gate and its relay", () => {
  const inputs = [
    "crates/Cargo.lock",
    "crates/Cargo.toml",
    "crates/wafflify/src/lib.rs",
    "crates/wafflify-wasm/src/lib.rs",
    ".github/actions/wafflify-wasm/action.yml",
    "packages/waffle/scripts/build-wafflify.ts",
    "packages/waffle/tooling/libc/continuation.ts",
    "packages/waffle/tests/continuation-fork-tooling.ts",
    "packages/waffle/tests/continuation-fork-browser.ts",
    "packages/waffle/tests/continuation-fork-matrix.ts",
    "packages/waffle/tests/continuation-fork.test.ts",
    "packages/waffle/tests/continuation-launch.test.ts",
    "packages/waffle/tests/continuation-release.test.ts",
    "packages/waffle/tests/runtime-host-sources.ts",
    "packages/waffle/memory/reservations.ts",
  ]
  for (const path of inputs) {
    expect(selected("libc", path), path).toBe(true)
    expect(selected("relay", path), path).toBe(true)
  }
  const install = browserWebkitSteps.findIndex(
    (step) => step.uses === "./.github/actions/wafflify-wasm",
  )
  const gate = browserWebkitSteps.findIndex((step) => step.run === "bun run test:libc")
  expect(install).toBeGreaterThanOrEqual(0)
  expect(gate).toBeGreaterThan(install)
  expect(browserWebkitSteps[gate]?.if).toBe("needs.artifacts.outputs.libc == 'true'")
})

test("the packed CMake gate runs with libc and its sysroot cache inputs", () => {
  const step = browserWebkitSteps.find(
    (row) => row.run === "bun run --cwd packages/waffle test:cmake",
  )
  expect(step?.if).toBe("needs.artifacts.outputs.libc == 'true'")
  expect(record(step?.env).WASI_SDK_PATH).toBe("${{ runner.temp }}/wasi-sdk-35.0-x86_64-linux")
  for (const path of [
    "packages/waffle/cmake/waffle-toolchain.cmake",
    "tools/wasi-cxx-sysroot-outputs.txt",
    "packages/waffle/tooling/libc/test-cmake.ts",
    "packages/waffle/tooling/libc/cmake/simple.cpp",
  ]) {
    expect(selected("libc", path), path).toBe(true)
    expect(selected("relay", path), path).toBe(true)
  }
  for (const cache of ["libc-fixtures", "libc-sysroot"]) {
    const row = browserWebkitSteps.find(
      (item) => isRecord(item.with) && item.with.path === "${{ runner.temp }}/" + cache,
    )
    const key = String(record(row?.with).key)
    expect(key).toContain("'packages/waffle/cmake/**'")
    expect(key).toContain("'tools/wasi-cxx-sysroot-outputs.txt'")
  }
})

test("the native WASI command harness and libc profile inputs select libc qualification", () => {
  expect(selected("libc", "tools/rust-sdk/mixed/src/main.rs")).toBe(true)
  expect(selected("libc", "tools/rust-sdk/target.ts")).toBe(true)
  expect(selected("libc", "tools/program-wasi-command.ts")).toBe(true)
  expect(selected("libc", "tools/program-build-tools.ts")).toBe(true)
  expect(selected("libc", "tools/tar-gz.ts")).toBe(true)
  expect(selected("libc", "tools/wasi-libc-install.ts")).toBe(true)
  expect(selected("libc", "tools/program-fork-verifier.ts")).toBe(true)
  expect(selected("libc", "tools/program-fork-wasm.ts")).toBe(true)
  expect(selected("libc", "tools/program-optimize.ts")).toBe(true)
  expect(selected("libc", ".github/actions/program-optimizer/action.yml")).toBe(true)
  expect(selected("libc", "tools/linked-artifacts.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/test-wasi-libc.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/libc/fixtures.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/libc/threads.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/libc-guest-runner.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-device.expected")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/libc/socket-fixtures.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/build-rust-sysroot-fixtures.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/fixture-sysroot.ts")).toBe(true)
  // The Rust bundle in the libc fixture cache is keyed on its thread source and toolchain pins.
  for (const path of [
    "packages/waffle/tests/fixtures/threads.rs",
    "rust-toolchain.toml",
    "packages/waffle/rust-toolchain.toml",
  ])
    expect(selected("libc", path), path).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/vfs-guest.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/wasi-libc.json")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/build-wasi-libc.sh")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/signal-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-runtime.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-tooling.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-browser-runner.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/wasi-command-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/command-cwd-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/command-cwd-rust.rs")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sjlj.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc-tooling.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc-browser-runner.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-s2q.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-wrapper.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-start-command.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/sockets-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sockets.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sockets-stock.c")).toBe(true)
  for (const group of ["libc", "program_sdk"]) {
    expect(selected(group, "packages/waffle/scripts/wasi-libc.json"), group).toBe(true)
    expect(selected(group, "tools/tar-gz.ts"), group).toBe(true)
    expect(selected(group, "tools/wasi-libc-install.ts"), group).toBe(true)
    expect(selected(group, "tools/ci-release-download.ts"), group).toBe(true)
  }
  for (const unrelated of ["relay_server", "network"]) {
    expect(selected(unrelated, "packages/waffle/scripts/wasi-libc.json"), unrelated).toBe(false)
  }
  const sdkToolTests = programSmokeSteps.find((step) => step.run === "bun run test:program-sdk")
  expect(record(sdkToolTests?.env).WASI_SDK_PATH).toBe(
    "${{ runner.temp }}/wasi-sdk-35.0-x86_64-linux",
  )
  const fixturesCache = browserWebkitSteps.find((step) => step.id === "fixtures")
  const fixturesKey = String(record(fixturesCache?.with).key)
  // Every byte-producing input must reach the key, directly or through a fixture source glob.
  const keyInputs = Array.from(
    fixturesKey.match(/hashFiles\((.*)\)/)?.[1]?.matchAll(/'([^']+)'/g) ?? [],
    (match) => match[1]!,
  )
  for (const input of [
    "packages/waffle/tests/fixtures/libc-process.c",
    "packages/waffle/tests/fixtures/libc-proc-threads.c",
    "packages/waffle/tests/fixtures/libc-device.c",
    "packages/waffle/tooling/libc/fixtures.ts",
    "packages/waffle/tooling/libc/threads.ts",
    "packages/waffle/tooling/libc/socket-fixtures.ts",
    "packages/waffle/tests/fixtures/libc-cloexec-stock.c",
    "packages/waffle/tests/fixtures/libc-posix-wiring.c",
    "packages/waffle/tests/fixtures/libc-sjlj.c",
    "packages/waffle/tests/fixtures/libc-fixture.h",
    "packages/waffle/tests/fixtures/pipe-bytes.h",
    "packages/waffle/tests/fixtures/signal-guest.c",
    "packages/waffle/tests/fixtures/abort-guest.c",
    "packages/waffle/tests/signal-libc-runtime.ts",
    "packages/waffle/tests/signal-libc-tooling.ts",
    ".github/actions/program-optimizer/action.yml",
    "packages/waffle/tests/fixtures/libc-udp.c",
    "packages/waffle/tests/fixtures/tty-libc-guest.c",
    "tools/program-fork-verifier.ts",
    "tools/program-fork-wasm.ts",
    "packages/waffle/tests/fixtures/libc-fork-s2q.c",
    "packages/waffle/tests/fixtures/libc-fork-wrapper.c",
    "packages/waffle/tests/fixtures/libc-fork-start-command.c",
    "packages/waffle/tests/fork-libc-tooling.ts",
    "packages/waffle/tests/continuation-fork-tooling.ts",
    "packages/waffle/tests/fixtures/continuation-fork.c",
    "packages/waffle/tests/fixtures/continuation-fork-memory.h",
    "packages/waffle/tests/fixtures/libc-sockets.c",
    "packages/waffle/tests/fixtures/libc-sockets-stock.c",
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/tests/fixtures/threads.rs",
    "rust-toolchain.toml",
    "packages/waffle/rust-toolchain.toml",
  ]) {
    expect(
      keyInputs.some((pattern) => new Glob(pattern).match(input)),
      input,
    ).toBe(true)
  }
  expect(fixturesKey).toContain("-rust1.98.1-")
})

for (const name of ["browser", "libc"]) {
  test(`${name} selects runtime, dependency and workflow inputs`, () => {
    for (const path of [
      "packages/waffle/core/wasi.ts",
      "packages/waffle/core/memory-views.ts",
      "packages/waffle/vfs/engine.ts",
      "packages/waffle/proc/abi.ts",
      "packages/waffle/interrupt/rewriter.ts",
      "packages/waffle/browser/net/host.ts",
      "packages/waffle/index.ts",
      "packages/waffle/runtime.ts",
      "packages/waffle/runtime/capabilities.ts",
      "package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
    ])
      expect(selected(name, path), path).toBe(true)
  })

  test(`${name} does not run for docs, site or quality-only inputs`, () => {
    for (const path of [
      "README.md",
      "docs/host-abi.md",
      "plans/browser-runtime.md",
      "site/src/pages/index.astro",
      "site/package.json",
      "site/bun.lock",
      "tooling/ci-paths.test.ts",
      "standards.json",
    ])
      expect(selected(name, path), path).toBe(false)
  })
}

test("relay consumers download one executable fixture before their gates", () => {
  for (const path of [
    "packages/waffle/tests/network-relay-browser-runner.ts",
    "packages/waffle/tests/network-relay-worker.ts",
    "packages/waffle/tests/fixtures/preview1-relay.wat",
    "packages/waffle-relay/src/tcp-client.ts",
    "packages/waffle-relay/package.json",
    "packages/waffle-relay/server/src/main.rs",
    "packages/waffle-relay/conformance/launcher.ts",
    "packages/waffle-relay/scripts/build-server.ts",
  ])
    expect(selected("browser", path), path).toBe(true)
  // The relay libc tests (DNS and UDP) and both halves of the relay routes they go through.
  for (const path of [
    "packages/waffle/tests/dns-relay-libc.test.ts",
    "packages/waffle/tests/udp-relay-libc.test.ts",
    "packages/waffle/tests/udp-relay-browser-runner.ts",
    "packages/waffle/tests/public-loopback.ts",
    "packages/waffle-relay/src/udp-websocket.ts",
    "packages/waffle-relay/server/src/udp/association.rs",
    "packages/waffle-relay/src/dns-exchange.ts",
    "packages/waffle-relay/src/tcp-client.ts",
    "packages/waffle-relay/src/node-fetch.ts",
    "packages/waffle-relay/src/token.ts",
    "packages/waffle-relay/server/src/dns/mod.rs",
    "packages/waffle-relay/server/src/dns/scope.rs",
    "packages/waffle-relay/server/src/resolver.rs",
    "packages/waffle-relay/server/src/chain.rs",
    "packages/waffle-relay/server/src/server.rs",
    "packages/waffle-relay/server/src/address.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/src/tcp-async.ts",
    "packages/waffle-relay/conformance/launcher.ts",
    "packages/waffle-relay/conformance/launchers/native.ts",
  ])
    expect(selected("libc", path), path).toBe(true)
  // The WebKit job installs the staged binary for every libc or browser run instead of leaving
  // test:libc to build it again. Python-only runs need no relay, which artifacts may not stage.
  expect(browserWebkitJob.if).toContain("needs.artifacts.outputs.libc_or_browser == 'true'")
  for (const name of ["Install native relay fixture", "Make the relay fixture executable"])
    expect(browserWebkitSteps.find((step) => step.name === name)?.if, name).toBe(
      "needs.artifacts.outputs.libc_or_browser == 'true'",
    )
  for (const [job, steps, command] of [
    [core, coreSteps, "bun run relay:check"],
    [browserParallelJob, browserParallelSteps, "bun run test:browser"],
    [browserWebkitJob, browserWebkitSteps, "bun run test:browser"],
    // tests/dns-relay-libc.test.ts and tests/udp-relay-libc.test.ts go through the native relay.
    [browserWebkitJob, browserWebkitSteps, "bun run test:libc"],
  ] as const) {
    expect(job.needs).toEqual(job === core ? ["classify", "artifacts"] : "artifacts")
    const downloaded = steps.findIndex((step) => step.name === "Install native relay fixture")
    const executable = steps.findIndex((step) => step.name === "Make the relay fixture executable")
    const gate = steps.findIndex((step) => stringField(step.run).startsWith(command))
    expect(downloaded).toBeGreaterThanOrEqual(0)
    expect(record(steps[downloaded]?.with).name).toBe("waffle-relay-x86_64-linux-musl")
    expect(executable).toBeGreaterThan(downloaded)
    expect(String(steps[executable]?.run)).toContain("WAFFLE_RELAY_SERVER_BIN=$binary")
    expect(gate).toBeGreaterThan(executable)
  }
})

const consumerFilters = ["network", "program_sdk", "browser", "libc"] as const

test("relay image inputs stay out of unrelated consumer gates", () => {
  for (const path of [
    ".github/workflows/relay-image.yml",
    "packages/waffle-relay/server/Dockerfile",
    "packages/waffle-relay/scripts/stage-server.ts",
  ])
    for (const name of consumerFilters) expect(selected(name, path), `${name}: ${path}`).toBe(false)
})

test("shared workflow inputs select the gates that consume them", () => {
  for (const name of consumerFilters) {
    expect(selected(name, ".github/workflows/ci.yml"), name).toBe(true)
    for (const path of [
      ".github/actions/release-downloads/action.yml",
      ".github/actions/save-release-downloads/action.yml",
      ".github/actions/setup-tools/action.yml",
      "tools/ci-release-download.ts",
      "tools/ci-bootstrap-tools.ts",
    ])
      expect(selected(name, path), `${name}: ${path}`).toBe(true)
  }
  expect(selected("libc", ".github/actions/setup-wasmtime/action.yml")).toBe(true)
  for (const name of ["network", "program_sdk", "browser"])
    expect(selected(name, ".github/actions/setup-wasmtime/action.yml"), name).toBe(false)
  expect(selected("program_sdk", "tools/program-wasi-command.ts")).toBe(true)
  for (const runner of [
    "tools/program-wasi-kernel.ts",
    "tools/program-wasi-kernel.test.ts",
    "tools/fixtures/threaded-generator.c",
  ])
    expect(selected("program_sdk", runner), runner).toBe(true)
})

const release = record(
  YAML.parse(
    readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8"),
  ),
)
const releaseJobs = record(release.jobs)
const qualifyJob = record(releaseJobs.qualify)
const packJob = record(releaseJobs.pack)
const publishJob = record(releaseJobs.publish)
const tagJob = record(releaseJobs.tag)
const buildBinariesJob = record(releaseJobs["build-binaries"])
const attachBinariesJob = record(releaseJobs["attach-binaries"])
const STANDARDS_RELEASE_SHA = "94fbc2b771b085aecee8025ab4c74a25c4acb939"

test("release workflow isolates qualify, pack, publish, tag, build-binaries and attach-binaries with least privilege", () => {
  expect(release.on).toEqual({
    push: {
      branches: ["main"],
      paths: ["packages/waffle/package.json", "packages/waffle-relay/package.json"],
    },
    workflow_dispatch: null,
  })
  expect(release.permissions).toEqual({})
  expect(release.concurrency).toEqual({
    group: "release-npm",
    "cancel-in-progress": false,
  })
  expect(Object.keys(releaseJobs)).toEqual([
    "qualify",
    "pack",
    "publish",
    "tag",
    "build-binaries",
    "attach-binaries",
  ])
  for (const job of [
    qualifyJob,
    packJob,
    publishJob,
    tagJob,
    buildBinariesJob,
    attachBinariesJob,
  ]) {
    expect(job["runs-on"]).toBe("ubuntu-24.04")
  }
  expect(qualifyJob.if).toBe(
    "github.repository == 'waffle-computer/kernel' && github.ref == 'refs/heads/main'",
  )
  expect(qualifyJob.permissions).toEqual({ actions: "read", contents: "read" })
  expect(packJob.permissions).toEqual({ contents: "read" })
  expect(packJob.needs).toBe("qualify")
  expect(packJob.if).toBe("needs.qualify.outputs.publish == 'true'")
  expect(publishJob.permissions).toEqual({ "id-token": "write" })
  expect(publishJob.needs).toEqual(["qualify", "pack"])
  expect(publishJob.if).toBe("needs.qualify.outputs.publish == 'true'")
  expect(tagJob.permissions).toEqual({ contents: "write" })
  expect(tagJob.needs).toEqual(["qualify", "publish"])
  expect(tagJob.if).toBe("needs.qualify.outputs.publish == 'true'")
  expect(buildBinariesJob.permissions).toEqual({ contents: "read" })
  expect(buildBinariesJob.needs).toEqual(["qualify", "pack"])
  expect(buildBinariesJob.if).toBe("needs.qualify.outputs.publish == 'true'")
  expect(attachBinariesJob.permissions).toEqual({ contents: "write" })
  expect(attachBinariesJob.needs).toEqual(["qualify", "tag", "build-binaries"])
  expect(attachBinariesJob.if).toBe("needs.qualify.outputs.publish == 'true'")

  for (const [label, job, expectedDepth] of [
    ["qualify", qualifyJob, 2],
    ["pack", packJob, 2],
    ["build-binaries", buildBinariesJob, undefined],
  ] as const) {
    if (!Array.isArray(job.steps)) throw new Error(`expected ${label} steps`)
    const checkout = job.steps
      .map(record)
      .find((step) => stringField(step.uses).startsWith("actions/checkout@"))
    expect(record(checkout?.with).ref, label).toBe("${{ github.sha }}")
    expect(record(checkout?.with)["persist-credentials"], label).toBe(false)
    if (expectedDepth !== undefined) {
      expect(record(checkout?.with)["fetch-depth"], label).toBe(expectedDepth)
    }
  }
  for (const [label, job] of [
    ["publish", publishJob],
    ["tag", tagJob],
    ["attach-binaries", attachBinariesJob],
  ] as const) {
    if (!Array.isArray(job.steps)) throw new Error(`expected ${label} steps`)
    expect(
      job.steps.map(record).some((step) => stringField(step.uses).startsWith("actions/checkout@")),
      label,
    ).toBe(false)
  }
})

test("release restores the network artifact under the producer's exact key and paths", () => {
  const producer = artifactSteps.find((step) => step.id === "network-artifact")
  const restores = Object.values(releaseJobs).flatMap((job) => {
    const steps = record(job).steps
    if (!Array.isArray(steps)) throw new Error("expected release steps")
    return steps
      .map(record)
      .filter((step) => String(record(step.with ?? {}).path).includes("network.wasm"))
  })
  expect(restores).toHaveLength(1)
  expect(String(restores[0]?.uses)).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/)
  expect(record(restores[0]?.with).key).toBe(record(producer?.with).key)
  expect(record(restores[0]?.with).path).toBe(record(producer?.with).path)
})

test("release qualify verifies the plan via integrity-pinned standards CLI and gates downstream jobs", () => {
  if (!Array.isArray(qualifyJob.steps)) throw new Error("expected qualification steps")
  const qualifySteps = qualifyJob.steps.map(record)
  const installStep = qualifySteps.find((step) => step.name === "Install verified standards CLI")
  const ciInstall = (classify.steps as Record<string, unknown>[]).find(
    (step) => step.id === "install-standards",
  )
  expect(record(installStep?.env).STANDARDS_VERSION).toBe(record(ciInstall?.env).STANDARDS_VERSION)
  expect(record(installStep?.env).STANDARDS_INTEGRITY).toBe(
    record(ciInstall?.env).STANDARDS_INTEGRITY,
  )
  const planStep = qualifySteps.find((step) => step.id === "plan")
  expect(String(planStep?.run)).toContain('release verify --ci-proof --wait-ci "${args[@]}" --json')
  expect(String(planStep?.run)).toContain("--timeout-seconds 5400")

  const head = "532667dad7657283f6bf6150b9fbbd707a70944c"
  const before = "1111111111111111111111111111111111111111"
  const runPlan = (payload: unknown, exitCode = 0, event = "push") => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-release-qualify-"))
    const outFile = join(scratch, "output")
    try {
      const command = `
        node() {
          [[ "$1" == "$STANDARDS_CLI" ]] || return 1
          printf '%s\\n' "$PLAN_JSON"
          return "$PLAN_EXIT"
        }
        ${String(planStep?.run)}
      `
      const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", command], {
        env: {
          ...process.env,
          RUNNER_TEMP: scratch,
          GITHUB_OUTPUT: outFile,
          STANDARDS_CLI: "/trusted/cli.js",
          GITHUB_REPOSITORY: "waffle-computer/kernel",
          GITHUB_EVENT_NAME: event,
          GITHUB_SHA: head,
          BEFORE: before,
          PLAN_JSON: JSON.stringify(payload),
          PLAN_EXIT: String(exitCode),
        },
        timeout: 5_000,
      })
      const outputs = existsSync(outFile) ? readFileSync(outFile, "utf8").trim() : ""
      return { exitCode: result.exitCode, stdout: result.stdout.toString(), outputs }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  const unchanged = runPlan({
    verdict: "pass",
    versionChanged: false,
    headCommit: head,
    repository: "waffle-computer/kernel",
    packages: [],
  })
  expect(unchanged.exitCode).toBe(0)
  expect(unchanged.outputs).toBe("publish=false")

  const changed = runPlan({
    verdict: "pass",
    versionChanged: true,
    headCommit: head,
    repository: "waffle-computer/kernel",
    packages: [
      {
        name: "@waffle-os/runtime",
        version: "0.0.184",
        directory: "packages/waffle",
        primaryTag: "@waffle-os/runtime@0.0.184",
        extraTags: [],
        deferRelease: false,
        requireGitHead: true,
      },
      {
        name: "@waffle-os/relay",
        version: "0.0.184",
        directory: "packages/waffle-relay",
        primaryTag: "@waffle-os/relay@0.0.184",
        extraTags: [],
        deferRelease: true,
        requireGitHead: true,
      },
    ],
  })
  expect(changed.exitCode).toBe(0)
  expect(changed.outputs).toContain("publish=true")
  expect(changed.outputs).toContain("version=0.0.184")
  expect(changed.outputs).toContain(`expected_commit=${head}`)
  expect(changed.outputs).toContain("expected_repository=waffle-computer/kernel")
  expect(changed.outputs).toContain('"deferRelease":true')

  const failed = runPlan({ verdict: "findings", diagnostics: ["push CI failed"] }, 1)
  expect(failed.exitCode).toBe(1)
  expect(failed.stdout).toContain("::error::push CI failed")
})

test("release pack, publish, and tag use pinned isolated standards actions without legacy glue", () => {
  if (!Array.isArray(packJob.steps)) throw new Error("expected pack steps")
  const packSteps = packJob.steps.map(record)
  const packStep = packSteps.find(
    (entry) => entry.name === "Pack, smoke-test, and lint both npm archives",
  )
  expect(String(packStep?.run)).toContain(
    "bun scripts/publish-runtime.ts --pack-dir .build/runtime-npm",
  )
  expect(String(packStep?.run)).toContain(
    "bun scripts/publish-runtime.ts --verify-dir .build/runtime-npm",
  )
  expect(String(packStep?.run)).toContain(
    'bun packages/waffle/tooling/tarball-smoke.ts "$runtime_tgz"',
  )
  expect(String(packStep?.run)).toContain(
    'bun packages/waffle-relay/scripts/pack-check.ts "$relay_tgz"',
  )
  expect(String(packStep?.run)).toContain('node_modules/.bin/standards publint "$runtime_tgz"')
  expect(String(packStep?.run)).toContain('node_modules/.bin/standards publint "$relay_tgz"')

  const manifestStep = packSteps.find((entry) => entry.id === "manifest")
  expect(String(manifestStep?.run)).toContain("node_modules/.bin/standards release manifest")

  if (!Array.isArray(publishJob.steps)) throw new Error("expected publish steps")
  expect(publishJob.steps).toHaveLength(1)
  const publishStep = record(publishJob.steps[0])
  expect(publishStep.uses).toBe(
    `ShaulLavo/standards/actions/release-publish@${STANDARDS_RELEASE_SHA}`,
  )
  expect(record(publishStep.with)).toEqual({
    "artifact-id": "${{ needs.pack.outputs.artifact-id }}",
    "expected-manifest-sha256": "${{ needs.pack.outputs.manifest-sha256 }}",
    "expected-packages": "${{ needs.qualify.outputs.expected_packages }}",
    "expected-commit": "${{ needs.qualify.outputs.expected_commit }}",
    "expected-repository": "${{ needs.qualify.outputs.expected_repository }}",
    "npm-token": "${{ secrets.NPM_TOKEN }}",
  })

  if (!Array.isArray(tagJob.steps)) throw new Error("expected tag steps")
  expect(tagJob.steps).toHaveLength(1)
  const tagStep = record(tagJob.steps[0])
  expect(tagStep.uses).toBe(`ShaulLavo/standards/actions/release-tag@${STANDARDS_RELEASE_SHA}`)
  expect(record(tagStep.with)).toEqual({
    "published-packages": "${{ needs.publish.outputs.published-packages }}",
    "tag-plan": "${{ needs.qualify.outputs.tag_plan }}",
    "expected-commit": "${{ needs.qualify.outputs.expected_commit }}",
    "expected-repository": "${{ needs.qualify.outputs.expected_repository }}",
    "github-token": "${{ github.token }}",
  })

  const rootManifest = record(
    JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")),
  )
  const rootScripts = record(rootManifest.scripts)
  expect(rootScripts["release:version"]).toBe("standards release prepare")
  expect(rootScripts["release:publish"]).toBeUndefined()
})

test("browser selects runners, shared controls and guest fixtures", () => {
  for (const path of [
    "packages/waffle/scripts/test-browser.ts",
    "packages/waffle/scripts/browser-command.ts",
    "packages/waffle/scripts/browser-supervisor.ts",
    "packages/waffle/scripts/owned-command.ts",
    "packages/waffle/scripts/build-memory-group-fixture.ts",
    "packages/waffle/tooling/build-gpu-fixture.ts",
    "packages/waffle/tests/gpu-browser-runner.ts",
    "packages/waffle/tests/gpu-native-browser-runner.ts",
    "packages/waffle/tests/gpu-present-browser-runner.ts",
    "packages/waffle/tests/gpu-async-browser-runner.ts",
    "packages/waffle/tests/page-runner/browser-controls-runner.ts",
    "packages/waffle/tests/page-runner/browser-controls-suite.ts",
    "packages/waffle/tests/page-runner/gpu-async-controls-runner.ts",
    "packages/waffle/tests/threads-runtime-browser-runner.ts",
    "packages/waffle/tests/operation-diagnostics-browser-runner.ts",
    "packages/waffle/tests/fixtures/operation-page.ts",
    "packages/waffle/tests/fixtures/operation-observer-worker.ts",
    "packages/waffle/tests/fixtures/threads.rs",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/build-c-thread-fixture.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "tools/wasi-libc-install.ts",
    "tools/tar-gz.ts",
    "tools/ci-release-download.ts",
    "packages/waffle/browser/process-broker/threads/launch.ts",
    "packages/waffle/memory/reservations.ts",
    "packages/waffle/group/state.ts",
    "packages/waffle/link/code.ts",
    "packages/waffle/tests/fixtures/memory-group-member.c",
    "packages/waffle/rust-toolchain.toml",
    "rust-toolchain.toml",
  ])
    expect(selected("browser", path), path).toBe(true)
})

test("both browser shards share the browser-rust-cache key, paths and inputs with restore-only parallel", () => {
  const browser = "needs.artifacts.outputs.browser == 'true'"
  const producer = record(browserWebkitSteps.find((step) => step.id === "browser-rust-cache"))
  const consumer = record(browserParallelSteps.find((step) => step.id === "browser-rust-cache"))
  expect(producer.uses).toBe("actions/cache@v4")
  expect(consumer.uses).toBe("actions/cache/restore@v4")
  for (const step of [producer, consumer]) {
    expect(step.if).toBe(browser)
    expect(record(step.with).key).toBe(record(producer.with).key)
    expect(record(step.with).path).toBe(record(producer.with).path)
  }
  const key = String(record(producer.with).key)
  expect(key).toContain("p1-false-thr-true-v1-")
  expect(key).toContain("'packages/waffle/Cargo.lock'")
  expect(key).toContain("'rust-toolchain.toml'")
})

test("both browser shards run the thread runner on one Rust sysroot bundle, cached by its inputs", () => {
  const browser = "needs.artifacts.outputs.browser == 'true'"
  const bundle = "${{ runner.temp }}/rust-sysroot-fixtures"
  const [producer, consumer] = [browserWebkitSteps, browserParallelSteps].map((steps) =>
    record(steps.find((step) => step.id === "rust-sysroot-fixtures")),
  )
  // WebKit owns the cache entry; Chromium and Firefox only restore it.
  expect(producer?.uses).toBe("actions/cache@v4")
  expect(consumer?.uses).toBe("actions/cache/restore@v4")
  for (const step of [producer, consumer]) {
    expect(step?.if).toBe(browser)
    expect(record(step?.with).path).toBe(bundle)
    expect(record(step?.with).key).toBe(record(producer?.with).key)
  }
  const key = String(record(producer?.with).key)
  for (const input of [
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/tests/fixtures/threads.rs",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/rust-toolchain.toml",
    "rust-toolchain.toml",
  ])
    expect(key, input).toContain(`'${input}'`)
  for (const steps of [browserWebkitSteps, browserParallelSteps]) {
    const runs = steps.filter((step) =>
      stringField(step.run).includes("scripts/build-rust-sysroot-fixtures.ts"),
    )
    expect(runs.map((step) => step.if)).toEqual([
      `${browser} && steps.rust-sysroot-fixtures.outputs.cache-hit != 'true'`,
      browser,
    ])
    expect(stringField(runs[1]?.run)).toContain('"$RUNNER_TEMP/rust-sysroot-fixtures" --verify')
    const matrix = steps.find((step) => step.id === "browser-tests")
    expect(record(matrix?.env).THREAD_FIXTURE_DIR).toBe(bundle)
    expect(steps.indexOf(runs[1]!)).toBeLessThan(steps.indexOf(record(matrix)))
  }
})

/** Where a job puts the one archive the artifacts job packs. */
const runtimeArchive =
  "${{ runner.temp }}/runtime-archive/${{ needs.artifacts.outputs.runtime_archive }}"
const isArchiveDownload = (step: Record<string, unknown>) =>
  step.uses === "actions/download-artifact@v4" &&
  record(step.with).path === "${{ runner.temp }}/runtime-archive"

/** What installs the packed runtime in CI. The serial browser group runs the asset recovery check. */
const archiveCommands = [
  "bun run pack:check",
  "scripts/test-installed.ts",
  "test:node-host",
  "bun run test:libc",
  "tooling/libc/program-sdk-smoke.ts",
]
const usesArchive = (step: Record<string, unknown>) =>
  archiveCommands.some((command) => stringField(step.run).includes(command)) ||
  (isRecord(step.env) && step.env.WAFFLE_BROWSER_GROUP === "serial")

/** What decides the bytes of the packed runtime, besides the runtime's own source. */
const packers = [
  "packages/waffle/scripts/pack-runtime.ts",
  "packages/waffle/scripts/runtime-archive.ts",
  "packages/waffle/scripts/packed-source/constants.ts",
]

test("one job packs the published runtime and the jobs that check it share that archive", () => {
  const packs = Object.entries(jobs).flatMap(([name, job]) => {
    const steps = record(job).steps
    if (!Array.isArray(steps)) return []
    return steps
      .filter((step) => /bun run pack$/m.test(stringField(record(step).run)))
      .map(() => name)
  })
  expect(packs).toEqual(["artifacts"])
  const pack = artifactSteps.findIndex((step) => step.id === "pack")
  const run = stringField(artifactSteps[pack]?.run)
  // An unmatched glob fails the step, so a missing archive never reaches the upload.
  expect(run).toContain("shopt -s failglob")
  expect(run).toContain('archives=("$PWD"/packages/waffle/.build/pack/*.tgz)')
  const upload = record(artifactSteps[pack + 1])
  expect(record(upload.with).path).toBe("${{ steps.pack.outputs.path }}")
  expect(record(sharedArtifacts.outputs).runtime_archive).toBe("${{ steps.pack.outputs.archive }}")
  // A rerun of one job has a new attempt number and the old archive.
  expect(String(record(upload.with).name)).not.toContain("run_attempt")
  for (const [label, steps, consumers] of [
    ["core", coreSteps, 3],
    ["program-smoke", programSmokeSteps, 1],
    ["browser-parallel", browserParallelSteps, 1],
    ["browser-webkit", browserWebkitSteps, 2],
  ] as const) {
    const [download, ...others] = steps.filter(isArchiveDownload)
    expect(others, label).toEqual([])
    expect(record(download?.with).name, label).toBe(record(upload.with).name)
    // A failed pack only passes the artifacts job because these downloads then fail.
    expect(download?.["continue-on-error"], label).toBeUndefined()
    const users = steps.filter(usesArchive)
    expect(users, label).toHaveLength(consumers)
    for (const step of users) {
      expect(record(step.env).RUNTIME_ARCHIVE, label).toBe(runtimeArchive)
      expect(steps.indexOf(step), label).toBeGreaterThan(steps.indexOf(record(download)))
    }
  }
})

test("checks of the published package take the shared archive, and two others pack the source", () => {
  const source = (path: string) =>
    readFileSync(join(repositoryRoot, "packages/waffle", path), "utf8")
  for (const path of [
    "scripts/test-installed.ts",
    "tests/asset-load-recovery-browser-runner.ts",
    "tests/node-host/conformance.ts",
    "tooling/libc/program-sdk-smoke.ts",
    "tooling/tarball-smoke.ts",
  ])
    expect(source(path), path).toContain("await runtimeArchive(")
  expect(source("tooling/test-wasi-libc.ts")).toContain('"tests/node-host/conformance.ts"')
  // These test the build tools and the relay, not the rewrite, so they pack Git source.
  for (const path of [
    "tests/program-build-tools.test.ts",
    "../waffle-relay/scripts/install-check.ts",
  ])
    expect(source(path), path).toContain('"pm", "pack", "--ignore-scripts"')
})

test("a change to the packer runs every job that installs the package", () => {
  for (const filter of ["browser", "libc", "node_host", "program_sdk"])
    for (const path of packers) expect(selected(filter, path), `${filter} ${path}`).toBe(true)
})

test("the installed package runs the storage, socket, GPU and audio browser suites", () => {
  const installed = browserParallelSteps.find((step) =>
    stringField(step.run).includes("packages/waffle/scripts/test-installed.ts"),
  )
  const run = stringField(installed?.run)
  expect(run).toContain("bun scripts/test-browser.ts --engine chromium")
  const filters = Array.from(run.matchAll(/--filter (\S+)/g), ([, filter]) => filter)
  const runners = readFileSync(new URL("../scripts/test-browser.ts", import.meta.url), "utf8")
  expect(filters).toEqual([
    "storage-browser",
    "network-browser",
    "gpu-browser",
    "audio-browser",
    "vite-audio-media",
  ])
  for (const filter of filters) expect(runners).toContain(`/${filter}`)
  expect(record(installed?.env).RUNTIME_ARCHIVE).toBe(runtimeArchive)
  expect(record(installed?.env).GPU_FIXTURE_DIR).toBe("${{ runner.temp }}/gpu-fixture")
  expect(installed?.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(installed?.["continue-on-error"]).toBeUndefined()
})

const parallelProtocolPath = "${{ runner.temp }}/waffle-browser-parallel-protocol.log"
const webkitProtocolPath = "${{ runner.temp }}/waffle-browser-webkit-protocol.log"

test("browser shards partition the complete matrix into parallel and serial groups and retain distinct evidence", () => {
  const parallelTest = browserParallelSteps.find(
    (step) =>
      step.run ===
      'bun run test:browser 2>&1 | tee "$RUNNER_TEMP/waffle-browser-parallel-protocol.log"',
  )
  expect(parallelTest?.id).toBe("browser-tests")
  expect(parallelTest?.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(parallelTest?.shell).toBe("bash")
  expect(parallelTest?.["continue-on-error"]).toBeUndefined()
  expect(record(parallelTest?.env).DEBUG).toBeUndefined()
  expect(record(parallelTest?.env).WAFFLE_BROWSER_GROUP).toBe("parallel")
  expect(record(parallelTest?.env).GPU_FIXTURE_DIR).toBe("${{ runner.temp }}/gpu-fixture")
  expect(record(parallelTest?.env).MEMORY_GROUP_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/memory-group-fixture",
  )
  expect(record(parallelTest?.env).THREAD_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/rust-sysroot-fixtures",
  )
  const parallelUpload = artifactStep(browserParallelSteps, parallelProtocolPath)
  expect(parallelUpload.if).toBe("failure() && needs.artifacts.outputs.browser == 'true'")
  expect(record(parallelUpload.with).name).toBe(
    "browser-protocol-parallel-${{ github.run_id }}-${{ github.run_attempt }}",
  )

  const webkitTest = browserWebkitSteps.find(
    (step) =>
      step.run ===
      'bun run test:browser 2>&1 | tee "$RUNNER_TEMP/waffle-browser-webkit-protocol.log"',
  )
  expect(webkitTest?.id).toBe("browser-tests")
  expect(webkitTest?.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(webkitTest?.shell).toBe("bash")
  expect(webkitTest?.["continue-on-error"]).toBeUndefined()
  expect(record(webkitTest?.env).DEBUG).toBeUndefined()
  expect(record(webkitTest?.env).WAFFLE_BROWSER_GROUP).toBe("serial")
  expect(record(webkitTest?.env).GPU_FIXTURE_DIR).toBe("${{ runner.temp }}/gpu-fixture")
  expect(record(webkitTest?.env).MEMORY_GROUP_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/memory-group-fixture",
  )
  expect(record(webkitTest?.env).THREAD_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/rust-sysroot-fixtures",
  )
  const result = "${{ runner.temp }}/browser-controls-results.json"
  expect(record(webkitTest?.env).BROWSER_CONTROLS_RESULT).toBe(result)

  const controlsUpload = artifactStep(browserWebkitSteps, `${result}*`)
  const protocolUpload = artifactStep(browserWebkitSteps, webkitProtocolPath)
  expect(controlsUpload.if).toBe("always() && needs.artifacts.outputs.browser == 'true'")
  expect(record(controlsUpload.with)["if-no-files-found"]).toBe("warn")
  expect(protocolUpload.if).toBe("failure() && needs.artifacts.outputs.browser == 'true'")
  expect(record(protocolUpload.with).name).toBe(
    "browser-protocol-webkit-${{ github.run_id }}-${{ github.run_attempt }}",
  )
  expect(browserWebkitSteps.indexOf(controlsUpload)).toBeLessThan(
    browserWebkitSteps.indexOf(protocolUpload),
  )
})

test("site runs independently before network preparation and blocks Complete CI gate on failure", () => {
  const site = coreSteps.filter(
    (step) => step["working-directory"] === "site" && step.id !== "site-smoke",
  )
  expect(site.map((step) => step.run)).toEqual([
    "bun install --frozen-lockfile",
    "bun run build",
    "bun run typecheck",
    "bun run test",
  ])
  const [install, build, typecheck, siteTest] = site
  expect(install?.if).toBeUndefined()
  expect(build?.if).toBe("steps.site-install.outcome == 'success'")
  expect(typecheck?.if).toBe("steps.site-install.outcome == 'success'")
  expect(siteTest?.if).toBe("steps.site-install.outcome == 'success'")
  const networkCache = coreSteps.findIndex((step) => step.id === "network-artifact")
  for (const step of site) {
    expect(step["continue-on-error"]).toBe(true)
    expect(coreSteps.indexOf(step)).toBeLessThan(networkCache)
  }
  const finalGate = coreSteps.find((step) => step.name === "Require successful site checks")
  expect(finalGate?.if).toBe(
    "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
  )
  const env = {
    ...process.env,
    SITE_BUILD: "success",
    SITE_TYPECHECK: "success",
    SITE_TEST: "success",
    SITE_SELECTED: "true",
    SITE_SMOKE: "success",
  }
  const command = ["bash", "-eo", "pipefail", "-c", String(finalGate?.run)]
  expect(Bun.spawnSync(command, { env }).exitCode).toBe(0)
  for (const field of ["SITE_BUILD", "SITE_TYPECHECK", "SITE_TEST", "SITE_SMOKE"])
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(Bun.spawnSync(command, { env: { ...env, [field]: bad } }).exitCode).toBe(1)
  // A change outside the site skips the smoke check without failing the gate.
  const unselected = { ...env, SITE_SELECTED: "false", SITE_SMOKE: "skipped" }
  expect(Bun.spawnSync(command, { env: unselected }).exitCode).toBe(0)
})

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))

/** Repository files outside site/ that the site imports, renders or links to on GitHub. */
function siteRepoInputs(): string[] {
  const sources = Array.from(
    new Glob("site/{src,scripts}/**/*.{astro,ts}").scanSync({ cwd: repoRoot }),
  )
  const inputs = new Set<string>()
  for (const source of sources) {
    const text = readFileSync(join(repoRoot, source), "utf8")
    for (const [, path] of text.matchAll(/\$\{DOCS\}\/([\w./-]+)/g)) inputs.add(`docs/${path}`)
    for (const [, path] of text.matchAll(/blob\/main\/([\w/-]+(?:\.[\w-]+)+)/g)) inputs.add(path!)
    for (const [, specifier] of text.matchAll(/(?:from\s+|import\()"(\.\.?\/[^"?]+)/g)) {
      const path = relative(repoRoot, resolve(repoRoot, dirname(source), specifier!))
      if (!path.startsWith("site/")) inputs.add(path)
    }
  }
  return Array.from(inputs).toSorted()
}

test("the site filter lists exactly the repository files the site reads or links", () => {
  const inputs = siteRepoInputs()
  // Spot-check the scan itself so an empty or partial result cannot pass.
  expect(inputs).toContain("docs/getting-started.md")
  expect(inputs).toContain("docs/host-abi.md")
  expect(inputs).toContain("docs/reference/compatibility.md")
  expect(inputs).toContain("packages/waffle-relay/package.json")
  expect(inputs).toContain("packages/waffle/programs/index.ts")
  expect(inputs).toContain("packages/waffle/scripts/owned-command.ts")
  const patterns = filters.site
  if (!Array.isArray(patterns)) throw new Error("expected site path patterns")
  const listed = patterns.filter(
    (pattern) => !String(pattern).startsWith(".github/") && pattern !== "site/**",
  )
  expect(listed.toSorted()).toEqual(inputs)
})

test("root and site lockfiles pin the same Playwright, so CI installs the browser the site drives", () => {
  for (const name of ["playwright", "playwright-core"]) {
    const pinned = (lock: string) =>
      new RegExp(`"${name}": \\["${name}@([^"]+)"`).exec(
        readFileSync(join(repoRoot, lock), "utf8"),
      )?.[1]
    const root = pinned("bun.lock")
    expect(root, name).toBeDefined()
    expect(pinned("site/bun.lock"), name).toBe(root)
  }
})

test("site inputs select the Chromium smoke check against the build core already made", () => {
  for (const path of [
    "docs/host-abi.md",
    "docs/getting-started.md",
    "packages/waffle/programs/index.ts",
    "site/src/pages/404.astro",
    "site/src/home.ts",
    "docs/sdk/wayland.md",
    "packages/waffle-relay/package.json",
    "site/scripts/smoke.ts",
    "site/scripts/smoke-ci.ts",
    "site/package.json",
    "site/bun.lock",
    ".github/workflows/ci.yml",
    ".github/actions/playwright-browsers/action.yml",
  ])
    expect(selected("site", path), path).toBe(true)
  for (const path of [
    "README.md",
    "docs/concepts.md",
    "packages/waffle/runtime.ts",
    "packages/waffle/browser/net/host.ts",
    "package.json",
    "bun.lock",
    "standards.json",
  ])
    expect(selected("site", path), path).toBe(false)

  const id = (name: string) => coreSteps.findIndex((step) => step.id === name)
  const rootInstall = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const key = coreSteps[id("site-playwright-cache")]
  const chromium = coreSteps[id("site-chromium")]
  const smoke = coreSteps[id("site-smoke")]
  const restore = coreSteps.find(
    (step) =>
      step.uses === "actions/cache/restore@v4" &&
      record(step.with).key === "${{ steps.site-playwright-cache.outputs.key }}",
  )
  const packageTests = coreSteps.findIndex((step) => step.name === packageTestsStepName)
  const siteGate = coreSteps.findIndex((step) => step.name === "Require successful site checks")
  expect(id("site-build")).toBeLessThan(rootInstall)
  expect(coreSteps[rootInstall]?.id).toBe("root-install")
  // The restored cache also holds WebKit and Firefox without their system packages; package
  // tests that launch any engine present must run before it lands.
  expect(packageTests).toBeGreaterThan(rootInstall)
  expect(packageTests).toBeLessThan(id("site-playwright-cache"))
  expect(id("site-smoke")).toBe(siteGate - 1)
  expect(key?.if).toBe(
    "${{ !cancelled() && needs.artifacts.outputs.site == 'true' && steps.site-build.outcome == 'success' && steps.root-install.outcome == 'success' }}",
  )
  // The same cache key the browser shards use, so the Chromium download is shared.
  const shardKey = browserWebkitSteps.find((step) => step.id === "playwright-cache")
  expect(key?.run).toBe(shardKey?.run)
  expect(restore?.if).toBe(
    "${{ !cancelled() && steps.site-playwright-cache.outcome == 'success' }}",
  )
  expect(record(restore?.with).path).toBe("~/.cache/ms-playwright")
  expect(chromium?.uses).toBe("./.github/actions/playwright-browsers")
  expect(chromium?.if).toBe(
    "${{ !cancelled() && steps.site-playwright-cache.outcome == 'success' }}",
  )
  expect(record(chromium?.with).browsers).toBe("chromium")
  expect(smoke?.if).toBe("${{ !cancelled() && steps.site-chromium.outcome == 'success' }}")
  expect(smoke?.["working-directory"]).toBe("site")
  expect(smoke?.run).toBe("bun run smoke:ci")
  expect(record(smoke?.env).ENGINES).toBe("chromium")
  expect(smoke?.["continue-on-error"]).toBe(true)
  const finalGate = coreSteps.find((step) => step.name === "Require successful site checks")
  expect(record(finalGate?.env).SITE_SELECTED).toBe("${{ needs.artifacts.outputs.site }}")
  expect(record(finalGate?.env).SITE_SMOKE).toBe("${{ steps.site-smoke.outcome }}")
  expect(record(sharedArtifacts.outputs).site).toBe("${{ steps.select.outputs.site }}")
})

test("Bun cache, network verification, workspace install and package checks run once in order", () => {
  const bunCaches = coreSteps.filter(
    (step) => step.uses === "actions/cache@v4" && record(step.with).path === "~/.bun/install/cache",
  )
  expect(bunCaches).toHaveLength(1)
  expect(record(bunCaches[0]?.with).key).toBe(
    "${{ runner.os }}-${{ runner.arch }}-bun-pm-v2-${{ env.BUN_VERSION }}-${{ hashFiles('bun.lock', 'site/bun.lock') }}",
  )

  const networkCache = coreSteps.findIndex((step) => step.id === "network-artifact")
  const verify = coreSteps.findIndex((step) =>
    stringField(step.run).includes(
      "bun run --cwd packages/waffle tooling/build-network.ts --verify",
    ),
  )
  const install = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const prepare = coreSteps.findIndex((step) => step.run === "bun run prepare:package")
  const quality = coreSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/waffle quality",
  )
  const allocRef = coreSteps.findIndex(
    (step) => step.run === "bun packages/waffle/tooling/prepare-allocation-reference.ts",
  )
  const tests = coreSteps.findIndex((step) => step.name === packageTestsStepName)
  const smoke = coreSteps.find((step) => step.run === packCheckCommand)

  expect(networkCache).toBeGreaterThan(coreSteps.indexOf(bunCaches[0]!))
  expect(verify).toBeGreaterThan(networkCache)
  expect(install).toBeGreaterThan(verify)
  expect(prepare).toBeGreaterThan(install)
  expect(quality).toBeGreaterThan(prepare)
  expect(allocRef).toBeGreaterThan(quality)
  expect(tests).toBeGreaterThan(allocRef)
  expect(record(smoke?.env).TMPDIR).toBe("${{ runner.temp }}")
  expect(coreSteps.filter((step) => step.name === packageTestsStepName)).toHaveLength(1)
  expect(String(coreSteps[tests]?.run)).toContain(
    "args=(./tests --parallel=4 --timings=.build/unit-test-timings.json --update-timings)",
  )
  expect(String(coreSteps[tests]?.run)).toContain(
    "bun packages/waffle/tooling/test-stall/reporter.ts",
  )
  expect(String(coreSteps[tests]?.run)).toContain("&& bun run test:ci")
  expect(
    coreSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
    ),
  ).toHaveLength(0)
  // program-smoke restores the Bun cache read-only and bootstraps the workspace independently.
  const smokeBunRestore = programSmokeSteps.filter(
    (step) =>
      step.uses === "actions/cache/restore@v4" && record(step.with).path === "~/.bun/install/cache",
  )
  expect(smokeBunRestore).toHaveLength(1)
  expect(
    programSmokeSteps.filter(
      (step) =>
        step.uses === "actions/cache@v4" && record(step.with).path === "~/.bun/install/cache",
    ),
  ).toHaveLength(0)
  const smokeNetwork = programSmokeSteps.findIndex(
    (step) => step.name === "Install shared network artifact",
  )
  const smokeVerify = programSmokeSteps.findIndex((step) =>
    stringField(step.run).includes(
      "bun run --cwd packages/waffle tooling/build-network.ts --verify",
    ),
  )
  const smokeInstall = programSmokeSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const smokePrepare = programSmokeSteps.findIndex((step) => step.run === "bun run prepare:package")
  expect(smokeVerify).toBeGreaterThan(smokeNetwork)
  expect(smokeInstall).toBeGreaterThan(smokeVerify)
  expect(smokePrepare).toBeGreaterThan(smokeInstall)

  const manifest = record(
    JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
  )
  expect(record(manifest.scripts).test).toBe("bun scripts/test-unit.ts")
  expect(record(manifest.scripts)["test:ci"]).toBe("bun test ./tooling/ci-paths.test.ts")
  const allocSource = readFileSync(
    new URL("./prepare-allocation-reference.ts", import.meta.url),
    "utf8",
  )
  expect(allocSource).toContain("fd1d23c223acbc854b8113fe1e37a7a183728697")
  expect(allocSource).toContain('"--depth=1"')
  expect(allocSource).not.toMatch(/--unshallow|fetch.*--all/)
})

test("network producer publishes one exact-key artifact that every parallel consumer downloads", () => {
  for (const path of [
    "packages/waffle/Cargo.toml",
    "packages/waffle/Cargo.lock",
    "packages/waffle/rust-toolchain.toml",
    "packages/waffle/network/src/lib.rs",
    "packages/waffle/network/tests/module.rs",
    "packages/waffle/tooling/build-network.ts",
    "packages/waffle/tooling/network-translator.ts",
    "packages/waffle/tooling/network-translator/package.json",
    "packages/waffle/tooling/network-translator/bun.lock",
    "packages/waffle/tooling/network-growth.ts",
    "packages/waffle/tooling/check-network-rust.ts",
    "packages/waffle/build.ts",
    "packages/waffle/prepare.ts",
    "packages/waffle/browser/net/module.ts",
    "packages/waffle/tests/network-module.test.ts",
    "packages/waffle/tests/network-module-host.test.ts",
    "packages/waffle/tests/network-wire.test.ts",
    "packages/waffle/tests/network-lazy.test.ts",
    "packages/waffle/tests/packaging.test.ts",
    "packages/waffle/tests/git-install.test.ts",
    "packages/waffle/tests/node-exports.test.ts",
    "packages/waffle/tests/runtime-size.test.ts",
  ])
    expect(selected("network", path), path).toBe(true)
  for (const path of ["docs/network.md", "site/src/pages/index.astro", "site/bun.lock"])
    expect(selected("network", path), path).toBe(false)

  const artifactSteps = Array.isArray(sharedArtifacts.steps)
    ? sharedArtifacts.steps.map(record)
    : []
  const producer = artifactSteps.find((step) => step.id === "network-artifact")
  expect(producer?.uses).toBe("actions/cache@v4")
  expect(record(producer?.with)["restore-keys"]).toBeUndefined()
  const key = String(record(producer?.with).key)
  expect(key).toContain("network-wasm-v2-")
  expect(key).toContain("tooling/network-translator/**")
  expect(key).toContain("tooling/network-growth.ts")
  for (const artifact of [
    "network.sha256",
    "network.buffer.js",
    "network.buffer.sha256",
    "network.growth.json",
  ])
    expect(String(record(producer?.with).path)).toContain(artifact)
  expect(
    artifactSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
    ),
  ).toHaveLength(1)
  const networkUpload = artifactSteps.find(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      record(step.with).name === "waffle-network-artifact",
  )
  expect(networkUpload).toBeDefined()
  expect(record(networkUpload?.with).path).toBe(record(producer?.with).path)
  // Parallel consumers download the shared network artifact and never compile build:network.
  for (const [label, steps] of [
    ["core", coreSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["rust-sdk", rustSdkSteps],
    ["relay-server", serverSteps],
  ] as const) {
    const installed = steps.find((step) => step.id === "network-artifact")
    expect(installed?.uses, label).toBe("actions/download-artifact@v4")
    expect(record(installed?.with), label).toEqual({
      name: "waffle-network-artifact",
      path: "packages/waffle/browser/net",
    })
    expect(
      steps.filter((step) =>
        stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
      ),
      label,
    ).toHaveLength(0)
  }

  const rustTest = coreSteps.find(
    (step) => step.name === "Rust native, state and actual WASM tests",
  )
  expect(String(rustTest?.run)).toContain("bun tooling/check-network-rust.ts")
  expect(String(rustTest?.run)).toContain(
    "cargo test --release -p waffle-tcp --features module-tests --locked",
  )
  expect(record(rustTest?.env).WAFFLE_TCP_MODULE).toContain("network.wasm")
  expect(coreSteps.some((step) => stringField(step.run).includes("network-source-smoke.ts"))).toBe(
    true,
  )
})

function selectChanges(...changes: string[]) {
  const env = Object.fromEntries(
    Object.keys(filters).map((key) => [
      `P_${key.toUpperCase()}`,
      String(changes.some((path) => selected(key, path))),
    ]),
  )
  return runCentralSelect(env)
}

test("program-smoke runs for SDK, runtime, network and live smoke inputs", () => {
  const smoke = "packages/waffle/tooling/libc/program-sdk-smoke.ts"
  for (const path of [
    smoke,
    "packages/waffle/tooling/fixtures/program-sdk-consumer.ts",
    "tools/program-release-smoke.ts",
    "tools/program-release-smoke.test.ts",
    "tools/program-optimize.test.ts",
    "tools/program-wafflify.test.ts",
    "tools/wasi-artifact-fixture.ts",
    "tools/fixtures/stock-locks.c",
    "tools/tsconfig.kernel-tools.json",
    ".github/workflows/release.yml",
    "tools/stage-wafflify-release.ts",
    "tools/cargo-about.ts",
    "packages/waffle/runtime.ts",
    "packages/waffle/index.ts",
    "packages/waffle/network/src/virtual_udp.rs",
    "packages/waffle/tests/threads-guest-module.ts",
    "tools/program-symbols-fixture.ts",
    "tools/fixtures/stock-process.c",
    "tools/fixtures/threaded-fork-roots.c",
    "tools/program-wasi-command.ts",
    "tools/program-optimize.ts",
    "tools/program-build-tools.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "crates/wafflify-cli/src/main.rs",
    ".github/actions/wafflify-cli/action.yml",
    ".github/actions/program-optimizer/action.yml",
  ]) {
    expect(selected("program_sdk", path), path).toBe(true)
    expect(selectChanges(path).program_sdk, `${path} selectChanges`).toBe("true")
  }
  expect(selectChanges(".github/workflows/ci.yml").program_sdk).toBe("true")
  expect(selectChanges("docs/development.md").program_sdk).toBe("false")
  const rootScripts = record(
    record(JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"))).scripts,
  )
  const sdkSuites = String(rootScripts["test:program-sdk"])
    .split(/\s+/)
    .filter((token) => token.endsWith(".test.ts"))
  const sdkClosure = importClosure(sdkSuites.concat([smoke, "tools/program-release-smoke.ts"]))
  for (const path of sdkClosure) expect(selected("program_sdk", path), path).toBe(true)

  const check = programSmokeSteps.find((step) => step.run === `bun ${smoke} --with-c-build`)
  expect(check).toBeDefined()
  expect(record(check?.env).WASI_SDK_PATH).toBe("${{ runner.temp }}/wasi-sdk-35.0-x86_64-linux")
  const liveSmoke = programSmokeSteps.find((step) => step.run === "bun run smoke:programs")
  expect(liveSmoke).toBeDefined()
  const sdkTests = programSmokeSteps.find((step) => step.run === "bun run test:program-sdk")
  expect(sdkTests).toBeDefined()
  const cli = programSmokeSteps.findIndex((step) => step.uses === "./.github/actions/wafflify-cli")
  expect(cli).toBeGreaterThan(0)
  expect(programSmokeSteps.indexOf(record(check))).toBeGreaterThan(cli)
  expect(programSmokeSteps.indexOf(record(sdkTests))).toBeGreaterThan(cli)

  const coreToolsStep = coreSteps.find((step) =>
    stringField(step.run).includes("bun run test:tools"),
  )
  expect(stringField(coreToolsStep?.run)).toContain("bun run check:tools")
  expect(stringField(coreToolsStep?.run)).toContain(
    "bun run --cwd packages/waffle tsc -p ../../scripts/tsconfig.json",
  )
  const kernelTsconfig = record(
    JSON.parse(readFileSync(join(repositoryRoot, "tools/tsconfig.kernel-tools.json"), "utf8")),
  )
  const kernelIncludes = Array.isArray(kernelTsconfig.include)
    ? kernelTsconfig.include.map(String)
    : []
  for (const required of [
    "*.ts",
    "rust-sdk/**/*.ts",
    "wayland-sdk/**/*.ts",
    "wafflify/**/*.ts",
    "wafflify-differential/**/*.ts",
    "../scripts/*.ts",
  ])
    expect(kernelIncludes, required).toContain(required)
})

function extractTestFiles(command: string): string[] {
  return command
    .split(/\s+/)
    .filter((token) => /^(?:tools|scripts)\/\S+\.test\.ts$/.test(token) && !token.includes("*"))
}

function extractStepTestFiles(steps: readonly Record<string, unknown>[]): string[] {
  return steps.flatMap((step) => {
    const run = stringField(step.run)
    if (!/\b(?:bun\s+test|node\b[^\n]*--test)\b/.test(run)) return []
    return extractTestFiles(run)
  })
}

test("tool and script test suites have disjoint, complete CI homes", () => {
  const rootScripts = record(
    record(JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"))).scripts,
  )
  const ciPathsSource = readFileSync(new URL("./ci-paths.test.ts", import.meta.url), "utf8")
  const coreCiImports = Array.from(
    ciPathsSource.matchAll(/^import "\.\.\/\.\.\/\.\.\/((?:tools|scripts)\/[^"]+\.test\.ts)"/gm),
    (match) => match[1]!,
  )
  const coreToolsStep = coreSteps.find((step) =>
    stringField(step.run).includes("bun run test:tools"),
  )
  expect(coreToolsStep).toBeDefined()
  expect(coreToolsStep?.if).toBeUndefined()
  expect(core.if).toBe("github.event_name != 'pull_request' || !github.event.pull_request.draft")
  const coreToolTests = extractTestFiles(String(rootScripts["test:tools"]))
  expect(coreToolTests).toContain("tools/node-scripts.test.ts")

  const simulatorStep = coreSteps.find((step) => step.run === "bun run test:sim")
  expect(simulatorStep?.if).toBe("needs.artifacts.outputs.simulator == 'true'")
  const simulatorTests = extractTestFiles(String(rootScripts["test:sim"]))

  const sdkStep = programSmokeSteps.find((step) => step.run === "bun run test:program-sdk")
  expect(sdkStep).toBeDefined()
  const programSdkTests = extractTestFiles(String(rootScripts["test:program-sdk"]))
  const wafflifyTests = extractStepTestFiles(wafflifySteps)
  expect(wafflifyTests).toEqual(["tools/wafflify-wasm.test.ts"])

  const rustSdkRuns = rustSdkSteps.map((step) => stringField(step.run)).join("\n")
  expect(rustSdkRuns).toContain("bun run test:rust-sdk")
  expect(rootScripts["test:rust-sdk"]).toBe("bun tools/rust-sdk/install.ts")
  const webkitRuns = browserWebkitSteps.map((step) => stringField(step.run)).join("\n")
  expect(webkitRuns).not.toContain("bun run test:rust-sdk")
  expect(webkitRuns).toContain("bun run test:wayland-sdk")
  const waylandSdkTests = extractTestFiles(String(rootScripts["test:wayland-sdk"]))

  const buckets: readonly [string, readonly string[]][] = [
    ["core:test:ci", coreCiImports],
    ["core:test:tools", coreToolTests],
    ["core:test:sim", simulatorTests],
    ["program-smoke", programSdkTests],
    ["wafflify", wafflifyTests],
    ["rust-sdk:test:rust-sdk", RUST_SDK_SUITES],
    ["browser-webkit:test:wayland-sdk", waylandSdkTests],
  ]
  const owners = new Map<string, string>()
  for (const [bucket, files] of buckets) {
    for (const file of files) {
      expect(owners.has(file), `${file} duplicated in ${owners.get(file)} and ${bucket}`).toBe(
        false,
      )
      owners.set(file, bucket)
    }
  }
  const trackedTests = ["tools", "scripts"]
    .flatMap((dir) => Array.from(new Glob(`${dir}/**/*.test.ts`).scanSync({ cwd: repositoryRoot })))
    .filter((file) => !file.includes("/node_modules/"))
  expect(Array.from(owners.keys()).toSorted()).toEqual(trackedTests.toSorted())
})

test("Wafflify verifies the musl archive when its build or license inputs change", () => {
  for (const path of [
    "tools/stage-wafflify-release.ts",
    "tools/cargo-about.ts",
    "LICENSE",
    "packages/waffle-relay/server/about.toml",
    "packages/waffle-relay/server/licenses.hbs",
  ])
    expect(selected("wafflify", path), path).toBe(true)
  for (const filter of ["relay", "relay_server"])
    expect(selected(filter, "tools/cargo-about.ts")).toBe(true)
  const stage = wafflifySteps.find((step) =>
    stringField(step.run).includes("bun tools/stage-wafflify-release.ts"),
  )
  expect(stage?.run).toContain("archive=wafflify-x86_64-unknown-linux-musl.tar.gz")
  expect(stage?.run).toContain('sha256sum "$out/$archive"')
  expect(stage?.run).toContain('tar -xzf "$out/$archive"')
  expect(stage?.run).toContain('test -x "$out/wafflify"')
})

test("wafflify checks both targets and compares the shared module with the native CLI", () => {
  for (const path of [
    "crates/wafflify/src/lib.rs",
    "crates/wafflify/tests/admit.rs",
    "crates/wafflify-cli/src/main.rs",
    "crates/wafflify-wasm/src/lib.rs",
    "crates/wafflify-wasm/Cargo.toml",
    ".github/actions/wafflify-wasm/action.yml",
    ".github/workflows/release.yml",
    "packages/waffle/prepare.ts",
    "packages/waffle/tests/wafflify.test.ts",
    "tools/wafflify-wasm.test.ts",
    "tools/program-wafflify.ts",
    "crates/Cargo.toml",
    "crates/Cargo.lock",
    "rust-toolchain.toml",
    // The CLI's prepared test runs the runtime's prepared load path.
    "packages/waffle/tests/fixtures/prepared-check.ts",
    "packages/waffle/memory/declarations.ts",
  ])
    expect(selected("wafflify", path), path).toBe(true)
  const producer = importClosure(["packages/waffle/scripts/build-wafflify.ts"])
  for (const path of producer) expect(selected("wafflify", path), path).toBe(true)
  const parity = importClosure(["tools/wafflify-wasm.test.ts"])
  for (const path of parity.filter((path) => path.startsWith("packages/waffle/tests/")))
    expect(selected("wafflify", path), path).toBe(true)
  // The corresponding-source archive carries every member of the preparation workspace.
  for (const filter of Object.keys(filters)) {
    if (!selected(filter, "crates/wafflify-cli/src/main.rs")) continue
    expect(selected(filter, "crates/wafflify-wasm/src/lib.rs"), filter).toBe(true)
  }
  // The differential test runs the TypeScript rewriter the interrupt pass ports: the oracle and
  // every module it imports, directly or not.
  const oracle = importClosure(["packages/waffle/tests/fixtures/interrupt-oracle.ts"])
  expect(oracle).toContain("packages/waffle/interrupt/rewriter-internal.ts")
  for (const path of oracle) expect(selected("wafflify", path), path).toBe(true)
  // The prepared check's loader, receipt, function map and symbol code. The memory ledger and
  // errno plumbing it also imports are covered by the runtime's own prepared tests.
  const prepared = importClosure(["packages/waffle/tests/fixtures/prepared-check.ts"])
  const interrupt = prepared.filter((path) => path.startsWith("packages/waffle/interrupt/"))
  expect(interrupt.length).toBeGreaterThan(4)
  for (const path of interrupt) expect(selected("wafflify", path), path).toBe(true)
  // The tool is its own Cargo workspace, so the program workspace's manifests don't select it.
  for (const path of [
    "docs/concepts.md",
    "packages/waffle/proc/index.ts",
    "Cargo.toml",
    "Cargo.lock",
  ])
    expect(selected("wafflify", path), path).toBe(false)
  const toolchain = wafflifySteps.find((step) => step.uses === "dtolnay/rust-toolchain@stable")
  expect(record(toolchain?.with).targets).toBe("wasm32-unknown-unknown,x86_64-unknown-linux-musl")
  const bun = wafflifySteps.find((step) => step.uses === "./.github/actions/setup-tools")
  expect(wafflifySteps.indexOf(record(bun))).toBeLessThan(
    wafflifySteps.findIndex((step) => stringField(step.run).includes("cargo test")),
  )
  const cargoStep = wafflifySteps.find((step) => stringField(step.run).includes("cargo test"))
  expect(cargoStep?.["working-directory"]).toBe("crates")
  const commands = wafflifySteps.map((step) => stringField(step.run)).join("\n")
  for (const command of [
    "cargo fmt --all -- --check",
    "cargo clippy --locked -p wafflify -p wafflify-cli --all-targets -- -D warnings",
    "cargo test --locked -p wafflify -p wafflify-cli",
    "cargo clippy --locked -p wafflify -p wafflify-wasm --target wasm32-unknown-unknown -- -D warnings",
  ])
    expect(commands).toContain(command)
  expect(commands).not.toMatch(/cargo (?:rustc|build)\b/)
  const parityCommand =
    'WAFFLIFY_EXECUTABLE="$PWD/crates/target/debug/wafflify" bun test tools/wafflify-wasm.test.ts'
  expect(commands.indexOf(parityCommand)).toBeGreaterThan(commands.indexOf("cargo test"))
  // The runtime consumers do not build Wafflify Wasm.
  for (const [label, steps] of [
    ["core", coreSteps],
    ["program-smoke", programSmokeSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["rust-sdk", rustSdkSteps],
    ["relay-server", serverSteps],
  ] as const)
    for (const step of steps) expect(stringField(step.run), label).not.toContain("-p wafflify")
})

const packCheckCommand = 'bun run pack:check "$RUNTIME_ARCHIVE"'

/** Package scripts that start BrowserRunnerLifecycle runners, keyed by package directory. */
const lifecycleSuites: Readonly<Record<string, readonly string[]>> = {
  ".": ["test:browser"],
  "packages/waffle": ["test:browser"],
}
const cppRunner = "packages/waffle/tests/cpp-conformance/runner.ts"
const pthreadRunner = "packages/waffle/tests/pthread-conformance/runner.ts"

/**
 * Directly launched runners that take their scratch from a variable of their own. Every other
 * runner needs STORAGE_SCRATCH_ROOT. An import closure cannot decide this: shared helpers such as
 * tests/isolated-page-runner.ts import the lifecycle and pass it their own root, so nearly every
 * runner's closure reaches it.
 */
const ownScratchRoots: Readonly<Record<string, string>> = {
  [cppRunner]: "WASI_LIBC_SCRATCH_ROOT",
  [pthreadRunner]: "PROCESS_SCRATCH_ROOT",
  "packages/waffle/tests/c-threads-runtime-browser-runner.ts": "PROCESS_SCRATCH_ROOT",
  "packages/waffle/tests/dns-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/fork-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/large-memory-browser-runner.ts": "PROCESS_SCRATCH_ROOT",
  "packages/waffle/tests/libc-fixture-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/linux-parity-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/popen-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/signal-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/udp-egress-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/udp-relay-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
}
const RUNNER_ENTRY = /-browser-runner\.ts$/

/** One `bun` invocation in a step: the directory it runs in and the script or file it starts. */
interface BunLaunch {
  readonly cwd: string
  readonly script?: string
  readonly file?: string
}

/** A directory relative to the repository root, without a trailing separator. */
function directoryUnder(base: string, path: string): string {
  return join(base, path).replace(/(?<=.)\/+$/, "")
}

/**
 * The first operand after any `--cwd` and `run` is the file or package script `bun` starts.
 * Bun's own subcommands (`install`, `test`, `x`) read as scripts no suite is named after.
 */
function bunLaunch(args: readonly string[], workingDirectory: string): BunLaunch {
  let cwd = workingDirectory
  let run = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--cwd") cwd = directoryUnder(workingDirectory, args[++index] ?? "")
    else if (arg.startsWith("--cwd="))
      cwd = directoryUnder(workingDirectory, arg.slice("--cwd=".length))
    else if (arg === "run" && !run) run = true
    else if (!arg.startsWith("-") && arg.endsWith(".ts")) return { cwd, file: arg }
    else if (!arg.startsWith("-")) return { cwd, script: arg }
  }
  return { cwd }
}

/**
 * Every `bun` invocation in a step's script, one per command, with its working directory.
 * Backslash line continuations are joined first. A command held in a shell variable, or
 * started by a script the step calls, is not followed.
 */
function bunLaunches(step: Readonly<Record<string, unknown>>): BunLaunch[] {
  const workingDirectory = directoryUnder(".", stringField(step["working-directory"]))
  const run = stringField(step.run).replaceAll(/\\\n/g, " ")
  return Array.from(run.matchAll(/\bbun((?:[ \t]+[^\s|;&]+)+)/g), (match) =>
    bunLaunch(match[1]!.trim().split(/[ \t]+/), workingDirectory),
  )
}

/** The variable a launch's browser scratch comes from, or undefined when it starts no runner. */
function scratchVariable(launch: BunLaunch): string | undefined {
  if (launch.file !== undefined) {
    const path = join(launch.cwd, launch.file)
    if (Object.hasOwn(ownScratchRoots, path)) return ownScratchRoots[path]
    return RUNNER_ENTRY.test(`/${path}`) ? "STORAGE_SCRATCH_ROOT" : undefined
  }
  const suites = lifecycleSuites[launch.cwd] ?? []
  return launch.script !== undefined && suites.includes(launch.script)
    ? "STORAGE_SCRATCH_ROOT"
    : undefined
}

/** The scratch variables a step's browser runners read. */
function scratchVariables(step: Readonly<Record<string, unknown>>): string[] {
  return bunLaunches(step).flatMap((launch) => scratchVariable(launch) ?? [])
}

function workflowSteps() {
  return Object.values(jobs).flatMap((job) => {
    const jobSteps = record(job).steps
    return Array.isArray(jobSteps) ? jobSteps.map(record) : []
  })
}

test("C++20 runs in the libc gate with both targets and the pinned yaml-cpp archive", () => {
  const directory = dirname(cppRunner)
  const sources = readdirSync(join(repositoryRoot, directory)).map((file) => join(directory, file))
  const inputs = sources.concat(importClosure([cppRunner], { dynamic: false }), [
    "packages/waffle/cmake/waffle-toolchain.cmake",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/scripts/build-wasi-libc.sh",
  ])
  expect(inputs.filter((path) => !selected("libc", path))).toEqual([])
  const runs = workflowSteps().filter((step) => step.run === `bun ${cppRunner}`)
  expect(runs).toHaveLength(1)
  const step = runs[0]!
  expect(step.if).toBe("needs.artifacts.outputs.libc == 'true'")
  expect(scratchVariables(step)).toEqual(["WASI_LIBC_SCRATCH_ROOT"])
  const env = record(step.env)
  expect(env.WASI_SDK_PATH).toBe("${{ runner.temp }}/wasi-sdk-35.0-x86_64-linux")
  const index = browserWebkitSteps.indexOf(step)
  expect(index).toBeGreaterThan(0)
  const before = browserWebkitSteps.slice(0, index)
  for (const action of [
    "release-downloads",
    "wafflify-wasm",
    "program-optimizer",
    "playwright-browsers",
  ])
    expect(
      before.some((row) => row.uses === "./.github/actions/" + action),
      action,
    ).toBe(true)
  const cache = before.find((row) => row.id === "cpp-fixtures")
  expect(cache?.uses).toBe("actions/cache@v4")
  expect(cache?.if).toBe(step.if)
  const options = record(cache?.with)
  expect(options.path).toBe(env.CPP_FIXTURE_CACHE)
  expect(env.CPP_FIXTURE_CACHE_HIT).toBe("${{ steps.cpp-fixtures.outputs.cache-hit }}")
  for (const input of [
    "env.WASI_SDK_SHA256",
    "steps.cpp-tools.outputs.version",
    directory + "/**",
    "packages/waffle/cmake/**",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/tooling/libc/packed-toolchain.ts",
    "tools/ci-release-download.ts",
    "tools/wasi-libc-install.ts",
  ])
    expect(options.key).toContain(input)
})

test("the pthread matrix selects the browser job for the native and Wasm fixture inputs", () => {
  const sources = [
    "packages/waffle/tests/pthread-conformance/fixture.h",
    "packages/waffle/tests/pthread-conformance/exit.c",
    "packages/waffle/tests/pthread-conformance/exit-only.c",
    "packages/waffle/tests/pthread-conformance/sync.c",
    "packages/waffle/tests/pthread-conformance/io.c",
    "packages/waffle/tests/pthread-conformance/process.c",
    "packages/waffle/tests/fixtures/libc-fixture.h",
    "packages/waffle/scripts/build-wasi-libc.sh",
    "packages/waffle/scripts/wasi-libc.json",
  ]
  const imports = importClosure([pthreadRunner], { dynamic: false })
  expect(imports).toContain("packages/waffle/tests/pthread-conformance/page.ts")
  expect(imports).toContain("packages/waffle/scripts/fixture-sysroot.ts")
  for (const path of sources.concat(imports)) expect(selected("browser", path), path).toBe(true)
})

test("the pthread matrix splits engines across browser shards with one shared fixture cache", () => {
  const runs = workflowSteps().filter((step) =>
    bunLaunches(step).some(({ cwd, file }) => file && join(cwd, file) === pthreadRunner),
  )
  expect(runs).toHaveLength(2)
  const [parallelStep, webkitStep] = runs
  expect(browserParallelSteps).toContain(parallelStep!)
  expect(browserWebkitSteps).toContain(webkitStep!)
  expect(parallelStep?.run).toBe(`bun ${pthreadRunner} --no-bun --engines chromium,firefox`)
  expect(webkitStep?.run).toBe(`bun ${pthreadRunner} --engines webkit`)
  const producerCache = record(browserWebkitSteps.find((item) => item.id === "pthread-fixtures"))
  const consumerCache = record(browserParallelSteps.find((item) => item.id === "pthread-fixtures"))
  expect(producerCache.uses).toBe("actions/cache@v4")
  expect(consumerCache.uses).toBe("actions/cache/restore@v4")
  expect(record(consumerCache.with).key).toBe(record(producerCache.with).key)
  expect(record(consumerCache.with).path).toBe(record(producerCache.with).path)
  const key = String(record(producerCache.with).key)
  for (const input of [
    "steps.pthread-cc.outputs.version",
    "env.WASI_SDK_SHA256",
    "packages/waffle/tests/pthread-conformance/**",
    "packages/waffle/core/control/thread-limits.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/tests/fixtures/libc-fixture.h",
  ])
    expect(key, input).toContain(input)
  for (const [label, steps, step, expectedBrowsers] of [
    ["browser-parallel", browserParallelSteps, parallelStep!, "chromium firefox"],
    ["browser-webkit", browserWebkitSteps, webkitStep!, "chromium firefox webkit"],
  ] as const) {
    expect(step.if, label).toBe("needs.artifacts.outputs.browser == 'true'")
    expect(scratchVariables(step), label).toEqual(["PROCESS_SCRATCH_ROOT"])
    const index = steps.indexOf(step)
    expect(index, label).toBeGreaterThan(0)
    const before = steps.slice(0, index)
    const sdk = before.find((item) => item.id === "sdk")
    expect(record(sdk?.with).path, label).toBe("${{ runner.temp }}/wasi-sdk-35.0-x86_64-linux")
    expect(record(step.env).WASI_SDK_PATH, label).toBe(record(sdk?.with).path)
    expect(record(step.env).PTHREAD_FIXTURE_CACHE, label).toBe(record(producerCache.with).path)
    expect(
      before.some((item) => item.name === "Install pinned wasi-sdk 35"),
      label,
    ).toBe(true)
    const install = before.find((item) => item.uses === "./.github/actions/playwright-browsers")
    expect(record(install?.with).browsers, label).toBe(expectedBrowsers)
  }
})

test("browser suite steps keep their scratch under the runner's temp directory", () => {
  // String-based: the suites spawn their runners by path, so no import graph names them.
  for (const [directory, scripts] of Object.entries(lifecycleSuites)) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, directory, "package.json"), "utf8"))
    for (const script of scripts)
      expect(record(record(manifest).scripts)[script], `${directory} ${script}`).toBeDefined()
  }
  for (const path of Object.keys(ownScratchRoots))
    expect(existsSync(join(repoRoot, path)), path).toBe(true)
  const steps = workflowSteps()
  const storage = steps.filter((step) => scratchVariables(step).includes("STORAGE_SCRATCH_ROOT"))
  expect(storage.length).toBeGreaterThanOrEqual(2)
  for (const step of steps)
    for (const variable of scratchVariables(step))
      expect(record(step.env)[variable], `${String(step.name)} ${variable}`).toBe(
        "${{ runner.temp }}",
      )
  const reads = (run: string, workingDirectory?: string) =>
    scratchVariables({ run, "working-directory": workingDirectory })
  for (const run of [
    "bun run test:browser 2>&1 | tee protocol.log",
    "bun run --cwd packages/waffle test:browser",
    "bun run --cwd=packages/waffle test:browser",
    "bun --cwd packages/waffle run test:browser",
    "bun packages/waffle/tests/notification-fairness-browser-runner.ts chromium",
    "bun packages/waffle/tests/gpu-async-browser-runner.ts chromium",
  ])
    expect(reads(run), run).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run test:browser", "packages/waffle")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun tests/tty-browser-runner.ts", "packages/waffle")).toEqual([
    "STORAGE_SCRATCH_ROOT",
  ])
  expect(reads("bun packages/waffle/tests/c-threads-runtime-browser-runner.ts")).toEqual([
    "PROCESS_SCRATCH_ROOT",
  ])
  expect(reads("bun packages/waffle/tests/dns-browser-runner.ts chromium")).toEqual([
    "WASI_LIBC_SCRATCH_ROOT",
  ])
  // Trailing separators, line continuations and Bun's script shorthand.
  expect(reads("bun run --cwd packages/waffle/ test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run test:browser", "packages/waffle/")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run \\\n  test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun install --frozen-lockfile && bun test tests/vfs.test.ts")).toEqual([])
})

test("the simulator runs in the Core job when it, or code it runs, changes", () => {
  for (const path of [
    "tools/waffle-sim/world.ts",
    "tools/waffle-sim/bun.lock",
    "packages/waffle/tests/sim/main.ts",
    "packages/waffle/tests/sim/diskfs/oracle/checker.ts",
    "packages/waffle/browser/shared-fs.ts",
    "packages/waffle/vfs/diskfs/engine.ts",
    "packages/waffle/testing/memory-disks.ts",
    "package.json",
    ".github/workflows/ci.yml",
  ])
    expect(selected("simulator", path), path).toBe(true)
  for (const path of ["README.md", "docs/storage.md", "site/package.json", "tools/tar-gz.ts"])
    expect(selected("simulator", path), path).toBe(false)
  expect(runCentralSelect({}).simulator).toBe("false")
  expect(runCentralSelect({ P_SIMULATOR: "true" }).simulator).toBe("true")
  expect(runCentralSelect({ P_SIMULATOR: "" }).simulator).toBe("true")
  expect(record(sharedArtifacts.outputs).simulator).toBe("${{ steps.select.outputs.simulator }}")
})

test("every path filter is read by the CI selection", () => {
  // A filter is read when an env var carries its output and the script uses that var.
  const script = String(select?.run)
  const read = new Set(
    Object.entries(record(select?.env))
      .filter(([name]) => new RegExp(`\\$${name}\\b`).test(script))
      .flatMap(([, value]) =>
        Array.from(
          String(value).matchAll(/steps\.paths\.outputs\.([a-z0-9_]+)/g),
          (match) => match[1]!,
        ),
      ),
  )
  expect(Object.keys(filters).filter((name) => !read.has(name))).toEqual([])
})

import "../../../tools/ci-main-base.test.ts"
import "../../../tools/ci-release-coverage.test.ts"
import "../../../tools/ci-release-download.test.ts"
import "../../../tools/ci-cache-save.test.ts"
import "../../../tools/ci-changeset-check.test.ts"

test("relay-server checks, builds the candidate image once and runs the rows on it, only when its inputs change", () => {
  expect(relayServer["runs-on"]).toBe("ubuntu-24.04")
  expect(relayServer.if).toBe(
    "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && needs.artifacts.outputs.relay_server == 'true'",
  )
  const patterns = filters.relay_server
  if (!Array.isArray(patterns)) throw new Error("expected relay_server patterns")
  const matches = (path: string) =>
    patterns.some((pattern) => new Glob(String(pattern)).match(path))
  for (const path of [
    ".github/workflows/relay-image.yml",
    ".github/workflows/release.yml",
    ".github/actions/relay-cargo-cache/action.yml",
    "tools/ci-relay-oci.ts",
    "packages/waffle-relay/server/Dockerfile",
    "packages/waffle-relay/server/about.toml",
    "packages/waffle-relay/scripts/stage-server.ts",
    "packages/waffle-relay/server/src/policy.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/server/rust-toolchain.toml",
    "packages/waffle-relay/scripts/build-server.ts",
    "packages/waffle-relay/scripts/build-server.test.ts",
    "packages/waffle-relay/conformance/vectors/tokens.json",
    "packages/waffle-relay/conformance/rows/wire-websocket.test.ts",
    "packages/waffle-relay/src/tcp-protocol.ts",
    "packages/waffle/browser/net/host.ts",
    "packages/waffle/network/src/lib.rs",
    "packages/waffle/Cargo.lock",
    "packages/waffle/tooling/build-network.ts",
    "packages/waffle/tooling/network-translator/package.json",
  ])
    expect(matches(path), path).toBe(true)
  for (const path of ["packages/waffle-relay/docs/reference.md", "packages/waffle/core/wasi.ts"])
    expect(matches(path), path).toBe(false)

  expect(runCentralSelect({ P_RELAY_SERVER: "false" }).relay_server).toBe("false")
  expect(runCentralSelect({ P_RELAY_SERVER: "true" }).relay_server).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_RELAY_SERVER: "" }).relay_server).toBe(
    "true",
  )
  expect(
    runCentralSelect({
      EVENT_NAME: "workflow_dispatch",
      PATHS_OUTCOME: "success",
      P_RELAY_SERVER: "false",
    }).relay_server,
  ).toBe("true")

  const checks = serverSteps.find((step) => step.name === "Format, lint and test the relay server")
  expect(checks?.["working-directory"]).toBe("packages/waffle-relay/server")
  expect(String(checks?.run)).toContain("cargo clippy --all-targets --locked -- -D warnings")
  const producer = serverSteps.find((step) =>
    stringField(step.run).includes("bun test ./packages/waffle-relay/scripts/build-server.test.ts"),
  )
  expect(producer?.if).toBeUndefined()
  const builds = serverSteps.filter((step) =>
    /cargo build|build-server\.ts|stage-server\.ts|ci-relay-oci\.ts build/.test(
      stringField(step.run),
    ),
  )
  // relay-server never compiles the release binary; it images the one relay-binary staged.
  expect(builds.map((step) => step.id)).toEqual(["image"])
  expect(builds[0]?.if).toBeUndefined()
  expect(String(builds[0]?.run)).toContain("steps.relay-binary.outputs.dir")
  const installed = serverSteps.find((step) => step.name === "Install the staged relay binary")
  expect(installed?.uses).toBe("actions/download-artifact@v4")
  expect(record(installed?.with).name).toBe("waffle-relay-x86_64-linux-musl")
  const staged = serverSteps.find((step) => step.id === "relay-binary")
  expect(serverSteps.indexOf(staged!)).toBeGreaterThan(serverSteps.indexOf(installed!))
  expect(serverSteps.indexOf(staged!)).toBeLessThan(serverSteps.indexOf(builds[0]!))
  const rows = serverSteps.find((step) => step.name === "Conformance rows on the candidate image")
  expect(rows?.if).toBeUndefined()
  // All parallel consumers download the verified shared network artifact from `artifacts`.
  const restored = serverSteps.find((step) => step.id === "network-artifact")
  expect(restored?.uses).toBe("actions/download-artifact@v4")
  expect(record(restored?.with)).toEqual({
    name: "waffle-network-artifact",
    path: "packages/waffle/browser/net",
  })
  const verify = serverSteps.findIndex((step) =>
    stringField(step.run).includes("tooling/build-network.ts --verify"),
  )
  expect(verify).toBeGreaterThan(serverSteps.indexOf(restored!))
  expect(verify).toBeLessThan(serverSteps.indexOf(rows!))
  expect(record(rows?.env).WAFFLE_RELAY_SERVER_IMAGE).toBe("${{ steps.image.outputs.reference }}")
  expect(String(rows?.run)).toContain("conformance/rows")
  const roundTrip = serverSteps.find(
    (step) => step.name === "Prove candidate image digest round trip",
  )
  expect(serverSteps.indexOf(roundTrip!)).toBeGreaterThan(serverSteps.indexOf(rows!))
  expect(roundTrip?.if).toBeUndefined()
  expect(record(roundTrip?.env).DIGEST).toBe("${{ steps.image.outputs.digest }}")
  expect(String(roundTrip?.run)).toContain('"$REGISTRY/waffle-relay-published@$DIGEST"')
  expect(String(roundTrip?.run)).toContain(
    'bun tools/ci-relay-oci.ts readback "$STAGE" "$reference"',
  )
  const uploads = serverSteps.filter((step) => step.uses === "actions/upload-artifact@v4")
  expect(uploads.map((step) => record(step.with).name)).toEqual(["waffle-relay-candidate-image"])
})

const binaryCache = artifactSteps.find((step) => step.id === "binary-cache")
const artifactRelayPatterns = filters.relay
/** The `hashFiles` patterns that key the staged relay binary. */
const binaryInputs = Array.from(
  String(record(binaryCache?.with).key).matchAll(/'([^']+)'/g),
  (match) => match[1]!,
)
const compiles = (path: string) => binaryInputs.some((pattern) => new Glob(pattern).match(path))
const selectsRelay = (path: string) =>
  Array.isArray(artifactRelayPatterns) &&
  artifactRelayPatterns.some((pattern) => new Glob(String(pattern)).match(path))

test("artifacts stages one relay binary for every consumer when relay inputs change", () => {
  expect(paths?.["continue-on-error"]).toBe(true)
  expect(record(sharedArtifacts.outputs)).toMatchObject({
    paths_outcome: "${{ steps.paths.outcome }}",
    selection_valid: "${{ steps.select.outputs.selection_valid }}",
    relay: "${{ steps.select.outputs.relay }}",
    relay_server: "${{ steps.select.outputs.relay_server }}",
    program_sdk: "${{ steps.select.outputs.program_sdk }}",
    browser: "${{ steps.select.outputs.browser }}",
    libc_or_browser: "${{ steps.select.outputs.libc_or_browser }}",
    network_built: "${{ steps.network-artifact.outputs.cache-hit != 'true' }}",
  })
  expect(binaryCache?.uses).toBe("actions/cache@v4")
  expect(binaryCache?.if).toBe("steps.select.outputs.relay == 'true'")
  expect(String(record(binaryCache?.with).path)).toBe(
    "${{ runner.temp }}/relay-stage/x86_64-unknown-linux-musl",
  )
  const relayMiss =
    "steps.select.outputs.relay == 'true' && steps.binary-cache.outputs.cache-hit != 'true'"
  const build = artifactSteps.find((step) => step.id === "build")
  expect(build?.if).toBe(relayMiss)
  expect(String(build?.run)).toContain(
    'bun packages/waffle-relay/scripts/stage-server.ts "$out" x86_64-unknown-linux-musl',
  )
  const cargo = artifactSteps.find((step) => step.uses === "./.github/actions/relay-cargo-cache")
  expect(cargo?.if).toBe(relayMiss)
  expect(record(cargo?.with).targets).toBe("x86_64-musl-release")
  const muslToolchain = artifactSteps.find(
    (step) =>
      step.uses === "dtolnay/rust-toolchain@stable" &&
      record(step.with).targets === "x86_64-unknown-linux-musl",
  )
  expect(muslToolchain?.if).toBe(relayMiss)
  const upload = artifactSteps.find(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      record(step.with).name === "waffle-relay-x86_64-linux-musl",
  )
  expect(upload?.if).toBe("steps.select.outputs.relay == 'true'")
  expect(record(upload?.with)).toMatchObject({
    name: "waffle-relay-x86_64-linux-musl",
    path: record(binaryCache?.with).path,
    "if-no-files-found": "error",
  })
  // Every pattern that triggers browser, libc or relay-server must also select the relay artifact.
  expect(selectsRelay("packages/waffle/tooling/libc/fixtures.ts")).toBe(true)
  expect(selectsRelay("packages/waffle/tooling/libc/threads.ts")).toBe(true)
  expect(selectsRelay("packages/waffle/tooling/libc/socket-fixtures.ts")).toBe(true)
  const serverPatterns = filters.relay_server
  const browserPatterns = filters.browser
  const libcPatterns = filters.libc
  if (
    !Array.isArray(serverPatterns) ||
    !Array.isArray(browserPatterns) ||
    !Array.isArray(libcPatterns)
  )
    throw new Error("expected browser, libc and relay_server patterns")
  const sampleFromPattern = (pattern: string) =>
    pattern.replace(/\/\*\*$/, "/sample.ts").replace(/\*/g, "sample")
  for (const pattern of browserPatterns.concat(serverPatterns, libcPatterns)) {
    const sample = sampleFromPattern(String(pattern))
    expect(selectsRelay(sample), `${pattern} -> ${sample}`).toBe(true)
  }
  for (const path of [
    "packages/waffle-relay/server/src/main.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/server/vendor/web-transport-proto/src/lib.rs",
    "packages/waffle-relay/server/rust-toolchain.toml",
    "packages/waffle-relay/server/about.toml",
    "packages/waffle-relay/LICENSE",
    "packages/waffle-relay/scripts/build-server.ts",
    "packages/waffle-relay/scripts/stage-server.ts",
  ])
    expect(compiles(path), path).toBe(true)
})

test("a docs-only change skips the relay binary, program-smoke, browser and relay-server jobs", () => {
  const docs = [
    "README.md",
    "docs/architecture.md",
    "docs/bun-patches.md",
    "packages/waffle-relay/docs/hosting.md",
    "packages/waffle-relay/docs/waffle-relay.service",
    "packages/waffle-relay/README.md",
    "plans/ci-flakes.md",
  ]
  for (const path of docs) {
    expect(compiles(path), path).toBe(false)
    expect(selectsRelay(path), path).toBe(false)
  }
  expect(runCentralSelect({ P_RELAY: "false" }).relay).toBe("false")
  expect(runCentralSelect({ P_RELAY: "true" }).relay).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_RELAY: "" }).relay).toBe("true")
  expect(
    runCentralSelect({
      EVENT_NAME: "workflow_dispatch",
      PATHS_OUTCOME: "success",
      P_RELAY: "false",
    }).relay,
  ).toBe("true")

  // With relay=false, every relay cache, toolchain, build and upload step stays off even when the
  // cache is empty or evicted (binary-cache cache-hit != 'true').
  const evalCondition = (
    expr: unknown,
    state: { relay: boolean; binaryHit: boolean; networkHit: boolean; wafflifyHit?: boolean },
  ): boolean => {
    if (expr === undefined) return true
    if (typeof expr !== "string") throw new Error(`unexpected artifacts condition: ${typeof expr}`)
    const text = expr.trim()
    const vars: Record<string, boolean> = {
      "steps.select.outputs.relay == 'true'": state.relay,
      "steps.binary-cache.outputs.cache-hit != 'true'": !state.binaryHit,
      "steps.network-artifact.outputs.cache-hit != 'true'": !state.networkHit,
      "steps.wafflify-artifact.outputs.cache-hit != 'true'": state.wafflifyHit === false,
      "steps.network-artifact.outputs.cache-hit != 'true' || steps.wafflify-artifact.outputs.cache-hit != 'true'":
        !state.networkHit || state.wafflifyHit === false,
      "steps.pack.outcome == 'success'": true,
      "success() && env.CI_RELEASE_CACHE_INITIAL != ''": false,
    }
    if (text in vars) return vars[text]!
    if (
      text ===
      "steps.select.outputs.relay == 'true' && steps.binary-cache.outputs.cache-hit != 'true'"
    )
      return state.relay && !state.binaryHit
    throw new Error(`unexpected artifacts condition: ${text}`)
  }
  for (const networkHit of [true, false]) {
    const active = artifactSteps.filter((step) =>
      evalCondition(step.if, { relay: false, binaryHit: true, networkHit, wafflifyHit: false }),
    )
    expect(active.filter((step) => step.uses === "dtolnay/rust-toolchain@stable")).toHaveLength(1)
    expect(
      active.filter((step) => step.name === "Build Wafflify Wasm on a cache miss"),
    ).toHaveLength(1)
    // Packing the runtime needs the tools on every run.
    expect(active.some((step) => step.uses === "./.github/actions/setup-tools")).toBe(true)
  }
  for (const networkHit of [true, false])
    for (const binaryHit of [true, false]) {
      const active = artifactSteps
        .filter((step) => evalCondition(step.if, { relay: false, binaryHit, networkHit }))
        .map((step) => step.id ?? step.name ?? step.uses)
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain(
        "binary-cache",
      )
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain("build")
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain(
        "Upload the native relay fixture",
      )
      if (networkHit) {
        expect(active, `binaryHit=${binaryHit}`).toEqual([
          "actions/checkout@v4",
          "paths",
          "select",
          "network-artifact",
          "wafflify-key",
          "wafflify-artifact",
          "./.github/actions/release-downloads",
          "./.github/actions/setup-tools",
          "Verify Wafflify Wasm before upload",
          "Upload Wafflify Wasm",
          "Upload the shared network artifact",
          "Restore Bun package downloads",
          "Install the packing dependencies",
          "pack",
          "actions/upload-artifact@v4",
        ])
      } else {
        expect(active, `binaryHit=${binaryHit}`).toContain(
          "Build exact-input network artifact once",
        )
        expect(active, `binaryHit=${binaryHit}`).toContain("Upload the shared network artifact")
      }
    }
  // And when relay=true, a warm binary cache skips compiling while a cold cache builds once.
  const warmRelay = artifactSteps
    .filter((step) => evalCondition(step.if, { relay: true, binaryHit: true, networkHit: true }))
    .map((step) => step.id ?? step.name ?? step.uses)
  expect(warmRelay).not.toContain("build")
  expect(warmRelay).toContain("Upload the native relay fixture")
  const coldRelay = artifactSteps
    .filter((step) => evalCondition(step.if, { relay: true, binaryHit: false, networkHit: true }))
    .map((step) => step.id ?? step.name ?? step.uses)
  expect(coldRelay).toContain("build")
  expect(coldRelay).toContain("Upload the native relay fixture")

  // Core downloads the relay fixture only when artifacts selected it, runs conformance/meta
  // without compiling, and skips only the two relay-binary test files when relay is off.
  expect(coreSteps.find((step) => step.name === "Install native relay fixture")?.if).toBe(
    "needs.artifacts.outputs.relay == 'true'",
  )
  expect(coreSteps.find((step) => step.name === "Make the relay fixture executable")?.if).toBe(
    "needs.artifacts.outputs.relay == 'true'",
  )
  const metaStep = coreSteps.find((step) => step.name === "Check the relay ledger and harness")
  expect(String(metaStep?.run)).toContain("bun conformance/run.ts --no-build --")
  const testStep = coreSteps.find((step) => step.name === packageTestsStepName)
  expect(record(testStep?.env).RELAY_SELECTED).toBe("${{ needs.artifacts.outputs.relay }}")
  expect(String(testStep?.run)).toContain(
    "--path-ignore-patterns '**/network-relay-runner.test.ts'",
  )
  expect(String(testStep?.run)).toContain(
    "--path-ignore-patterns '**/network-safari-websocket.test.ts'",
  )

  // Docs-only matches none of program_sdk, browser, libc or relay_server, so those jobs
  // are skipped at the job level (0 runners started).
  for (const path of docs) {
    for (const filter of ["program_sdk", "browser", "libc", "relay_server"])
      expect(selected(filter, path), `${filter}: ${path}`).toBe(false)
  }
  const docsSelection = runCentralSelect({})
  expect(docsSelection.program_sdk).toBe("false")
  expect(docsSelection.browser).toBe("false")
  expect(docsSelection.libc_or_browser).toBe("false")
  expect(docsSelection.relay_server).toBe("false")
})

test("CI keeps reporting advisory, scopes report artifacts per attempt, and keeps PR code out of publish-report", () => {
  expect(record(core.permissions)).toEqual({ contents: "read" })
  expect(record(core.permissions)["pull-requests"]).toBeUndefined()

  const recordSite = coreSteps.find((step) => step.name === "Record site typecheck in CI report")
  expect(recordSite?.["continue-on-error"]).toBe(true)
  expect(recordSite?.["timeout-minutes"]).toBe(2)
  expect(String(recordSite?.run)).toContain('|| echo "::warning::')

  const qualityStep = coreSteps.find((step) => step.run === "bun run --cwd packages/waffle quality")
  const actionlintStep = coreSteps.find((step) => step.name === "Check GitHub workflows")
  expect(qualityStep?.["continue-on-error"]).toBeUndefined()
  expect(actionlintStep?.["continue-on-error"]).toBeUndefined()

  const codequalityStep = coreSteps.find((step) => step.id === "codequality")
  const codequalityUpload = coreSteps.find((step) => step.name === "Upload code quality report")
  expect(codequalityStep?.["continue-on-error"]).toBe(true)
  expect(codequalityStep?.["timeout-minutes"]).toBe(5)
  expect(codequalityUpload?.if).toBe("always() && steps.codequality.outcome == 'success'")
  expect(codequalityUpload?.["continue-on-error"]).toBe(true)
  expect(codequalityUpload?.["timeout-minutes"]).toBe(5)

  const reportUpload = coreSteps.find((step) => step.name === "Upload standards report records")
  expect(reportUpload?.id).toBe("standards-report-upload")
  expect(reportUpload?.uses).toBe("actions/upload-artifact@v4")
  expect(reportUpload?.if).toBe("always()")
  expect(reportUpload?.["continue-on-error"]).toBe(true)
  expect(reportUpload?.["timeout-minutes"]).toBe(2)
  expect(record(reportUpload?.with)).toMatchObject({
    name: "standards-report-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/standards-report/",
    "if-no-files-found": "ignore",
    "retention-days": 1,
  })
  expect(record(core.outputs).report_artifact).toBe(
    "${{ steps.standards-report-upload.outcome == 'success' && steps.standards-report-upload.outputs.artifact-id != '' && format('standards-report-{0}', github.run_attempt) || '' }}",
  )
  expect(coreSteps.find((step) => step.name === "Publish CI report")).toBeUndefined()

  expect(Array.isArray(gate.needs) ? gate.needs : []).not.toContain("publish-report")
  expect(publishReport.needs).toEqual([
    "classify",
    "release-smoke",
    "artifacts",
    "core",
    "program-smoke",
    "browser-parallel",
    "browser-webkit",
    "rust-sdk",
    "relay-server",
    "wafflify",
    "gate",
  ])
  expect(workflow.concurrency).toEqual({
    group: "${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  })
  expect(publishReport.if).toBe("${{ !cancelled() || github.event_name != 'pull_request' }}")
  expect(publishReport["continue-on-error"]).toBe(true)
  expect(publishReport["timeout-minutes"]).toBe(5)
  expect(record(publishReport.permissions)).toEqual({
    "pull-requests": "write",
    "id-token": "write",
  })
  for (const [id, rawJob] of Object.entries(jobs)) {
    if (id === "publish-report") continue
    const perms = isRecord(rawJob) && isRecord(rawJob.permissions) ? rawJob.permissions : undefined
    expect(perms?.["id-token"], id).toBeUndefined()
  }

  // publish-report never checks out PR code, runs local actions, reads PR caches, or runs bun install.
  for (const step of publishReportSteps) {
    const uses = typeof step.uses === "string" ? step.uses : ""
    const run = typeof step.run === "string" ? step.run : ""
    expect(uses).not.toStartWith("actions/checkout@")
    expect(uses).not.toStartWith("./.github/actions/")
    expect(uses).not.toStartWith("actions/cache")
    expect(run).not.toContain("bun install")
  }
})

test("publish-report pins publisher integrity and wires standalone CLI steps", () => {
  const installStandards = record(
    publishReportSteps.find((step) => step.name === "Install verified standards publisher"),
  )
  expect(installStandards.id).toBe("install-standards")
  expect(installStandards["continue-on-error"]).toBe(true)
  expect(installStandards["timeout-minutes"]).toBe(2)
  const installEnv = record(installStandards.env)
  expect(installEnv.GITHUB_TOKEN).toBe("")
  const rootManifest = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { readonly devDependencies: Readonly<Record<string, string>> }
  const rootLock = Bun.JSONC.parse(
    readFileSync(new URL("../../../bun.lock", import.meta.url), "utf8"),
  ) as { readonly packages: Readonly<Record<string, readonly unknown[]>> }
  const expectedVersion = rootManifest.devDependencies["@shaulavo/standards"]
  expect(expectedVersion).toBeDefined()
  expect(installEnv.STANDARDS_VERSION).toBe(expectedVersion)
  const standardsLockEntry = rootLock.packages["@shaulavo/standards"]
  expect(standardsLockEntry?.[0]).toBe(`@shaulavo/standards@${expectedVersion}`)
  expect(installEnv.STANDARDS_INTEGRITY).toBe(standardsLockEntry?.[3])

  const reportDownload = record(
    publishReportSteps.find((step) => step.name === "Download standards report records"),
  )
  expect(reportDownload.if).toBe(
    "steps.install-standards.outcome == 'success' && needs.core.outputs.report_artifact != ''",
  )
  expect(reportDownload.uses).toBe("actions/download-artifact@v4")
  expect(reportDownload["continue-on-error"]).toBe(true)
  expect(record(reportDownload.env).GITHUB_TOKEN).toBe("")
  expect(record(reportDownload.with).name).toBe("${{ needs.core.outputs.report_artifact }}")

  const recordJobs = record(
    publishReportSteps.find((step) => step.name === "Record top-level job outcomes"),
  )
  expect(recordJobs.if).toBe("steps.install-standards.outcome == 'success'")
  expect(recordJobs["continue-on-error"]).toBe(true)
  expect(record(recordJobs.env).GITHUB_TOKEN).toBe("")
  expect(record(recordJobs.env).STANDARDS_CLI).toBe(
    "${{ runner.temp }}/standards-cli/package/dist/cli.js",
  )
  expect(String(recordJobs.run)).toContain(
    'timeout 15 env -u GITHUB_JOB -u GITHUB_RUN_ATTEMPT node "$STANDARDS_CLI" report record',
  )
  expect(String(recordJobs.run)).toContain('--producer-job "$gate"')
  expect(String(recordJobs.run)).toContain('|| echo "::warning::')
  for (const jobName of [
    "classify",
    "release-smoke",
    "artifacts",
    "core",
    "program-smoke",
    "browser-parallel",
    "browser-webkit",
    "rust-sdk",
    "relay-server",
    "wafflify",
  ]) {
    expect(String(recordJobs.run), jobName).toContain(`record_job "${jobName}"`)
  }

  const publishStep = record(publishReportSteps.find((step) => step.name === "Publish CI report"))
  expect(publishStep.if).toBe("steps.install-standards.outcome == 'success'")
  expect(publishStep["continue-on-error"]).toBe(true)
  expect(publishStep["timeout-minutes"]).toBe(5)
  expect(record(publishStep.env).STANDARDS_CLI).toBe(
    "${{ runner.temp }}/standards-cli/package/dist/cli.js",
  )
  expect(record(publishStep.env).GATE_RESULT).toBe("${{ needs.gate.result }}")
  expect(record(publishStep.env).STANDARDS_INGEST_URL).toBe("${{ vars.STANDARDS_INGEST_URL }}")
  expect(record(publishStep.env).STANDARDS_REPORT_SOURCE).toBe("workflow-rollup")
  expect(String(publishStep.run)).toContain('timeout 240 node "$STANDARDS_CLI"')
})

test("publish-report install step rejects tampered tarballs and runs the verified standalone CLI", () => {
  const installStandards = record(
    publishReportSteps.find((step) => step.name === "Install verified standards publisher"),
  )
  const installEnv = record(installStandards.env)
  const recordJobs = record(
    publishReportSteps.find((step) => step.name === "Record top-level job outcomes"),
  )
  const publishStep = record(publishReportSteps.find((step) => step.name === "Publish CI report"))

  const scratch = mkdtempSync(join(tmpdir(), "waffle-publish-report-"))
  try {
    // Verify install-standards rejects tampered tarballs and extracts verified packages cleanly.
    const fixtureRoot = join(scratch, "fixture")
    const fixturePkg = join(fixtureRoot, "package")
    const realStandardsDir = new URL("../../../node_modules/@shaulavo/standards/", import.meta.url)
    mkdirSync(join(fixturePkg, "dist"), { recursive: true })
    writeFileSync(
      join(fixturePkg, "package.json"),
      readFileSync(new URL("package.json", realStandardsDir)),
    )
    writeFileSync(
      join(fixturePkg, "dist", "cli.js"),
      readFileSync(new URL("dist/cli.js", realStandardsDir)),
    )
    const validTgz = join(scratch, "valid-standards.tgz")
    const tarCreate = Bun.spawnSync(["tar", "-czf", validTgz, "-C", fixtureRoot, "package"])
    expect(tarCreate.exitCode, tarCreate.stderr.toString()).toBe(0)
    const validIntegrity = `sha512-${createHash("sha512").update(readFileSync(validTgz)).digest("base64")}`
    const tamperedTgz = join(scratch, "tampered-standards.tgz")
    writeFileSync(tamperedTgz, "not-a-valid-tarball")

    const stubBinDir = join(scratch, "stub-bin")
    mkdirSync(stubBinDir, { recursive: true })
    const fakeCurl = join(stubBinDir, "curl")
    writeFileSync(
      fakeCurl,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
        "  shift",
        "done",
        'cp "$STUB_CURL_SOURCE" "$out"',
        "",
      ].join("\n"),
      "utf8",
    )
    chmodSync(fakeCurl, 0o755)

    const installTempBad = join(scratch, "runner-temp-bad")
    mkdirSync(installTempBad, { recursive: true })
    const badInstall = Bun.spawnSync(
      ["bash", "-eo", "pipefail", "-c", String(installStandards.run)],
      {
        cwd: scratch,
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: installTempBad,
          STUB_CURL_SOURCE: tamperedTgz,
          STANDARDS_VERSION: String(installEnv.STANDARDS_VERSION),
          STANDARDS_INTEGRITY: validIntegrity,
        },
      },
    )
    expect(badInstall.exitCode).not.toBe(0)
    expect(badInstall.stdout.toString()).toContain("standards CLI integrity mismatch")
    expect(existsSync(join(installTempBad, "standards-cli", "package", "dist", "cli.js"))).toBe(
      false,
    )

    const installTempGood = join(scratch, "runner-temp-good")
    mkdirSync(installTempGood, { recursive: true })
    const goodInstall = Bun.spawnSync(
      ["bash", "-eo", "pipefail", "-c", String(installStandards.run)],
      {
        cwd: scratch,
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: installTempGood,
          STUB_CURL_SOURCE: validTgz,
          STANDARDS_VERSION: String(installEnv.STANDARDS_VERSION),
          STANDARDS_INTEGRITY: validIntegrity,
        },
      },
    )
    expect(goodInstall.exitCode, goodInstall.stderr.toString()).toBe(0)
    const extractedCli = join(installTempGood, "standards-cli", "package", "dist", "cli.js")
    expect(existsSync(extractedCli)).toBe(true)

    // Run Record top-level job outcomes and Publish CI report against the extracted real CLI.
    const realReportDir = join(scratch, "real-report")
    const realSummaryFile = join(scratch, "real-summary.md")
    const recordRun = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(recordJobs.run)], {
      cwd: scratch,
      env: {
        ...process.env,
        GITHUB_JOB: "publish-report",
        GITHUB_RUN_ATTEMPT: "3",
        STANDARDS_CLI: extractedCli,
        STANDARDS_REPORT_DIR: realReportDir,
        CLASSIFY_RESULT: "success",
        RELEASE_SMOKE_RESULT: "skipped",
        ARTIFACTS_RESULT: "success",
        CORE_RESULT: "failure",
        PROGRAM_SMOKE_RESULT: "skipped",
        BROWSER_PARALLEL_RESULT: "skipped",
        BROWSER_WEBKIT_RESULT: "skipped",
        RUST_SDK_RESULT: "skipped",
        RELAY_SERVER_RESULT: "skipped",
        WAFFLIFY_RESULT: "skipped",
      },
    })
    expect(recordRun.exitCode, recordRun.stderr.toString()).toBe(0)
    const writtenRecords = new Map(
      readdirSync(realReportDir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => {
          const parsed = record(JSON.parse(readFileSync(join(realReportDir, name), "utf8")))
          return [String(parsed.gate), parsed] as const
        }),
    )
    expect(writtenRecords.get("classify")?.producerJob).toBe("classify")
    expect(writtenRecords.has("release-smoke")).toBe(false)
    expect(writtenRecords.get("artifacts")?.producerJob).toBe("artifacts")
    expect(writtenRecords.get("artifacts")?.producerAttempt).toBeUndefined()
    expect(writtenRecords.get("core")?.producerJob).toBe("core")
    expect(writtenRecords.get("core")?.producerAttempt).toBeUndefined()
    const realPublish = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(publishStep.run)], {
      cwd: scratch,
      env: {
        ...process.env,
        STANDARDS_CLI: extractedCli,
        STANDARDS_REPORT_DIR: realReportDir,
        GITHUB_STEP_SUMMARY: realSummaryFile,
        GATE_RESULT: "failure",
        CLASSIFY_RESULT: "success",
        RELEASE_SMOKE_RESULT: "skipped",
        ARTIFACTS_RESULT: "success",
        CORE_RESULT: "failure",
        PROGRAM_SMOKE_RESULT: "skipped",
        BROWSER_PARALLEL_RESULT: "skipped",
        BROWSER_WEBKIT_RESULT: "skipped",
        RUST_SDK_RESULT: "skipped",
        RELAY_SERVER_RESULT: "skipped",
        WAFFLIFY_RESULT: "skipped",
        PR_DRAFT: "true",
        IS_FORK: "false",
      },
    })
    expect(realPublish.exitCode, realPublish.stderr.toString()).toBe(0)
    const renderedSummary = readFileSync(realSummaryFile, "utf8")
    expect(renderedSummary).toContain("CI Failed")
    expect(renderedSummary).toContain("**core**")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("publish-report derives verdict from Complete CI gate and guards PR commenting", () => {
  const publishStep = publishReportSteps.find((step) => step.name === "Publish CI report")
  const scratch = mkdtempSync(join(tmpdir(), "waffle-publish-verdict-"))
  try {
    const stubCli = join(scratch, "stub-standards.mjs")
    const outFile = join(scratch, "args.txt")
    writeFileSync(
      stubCli,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(outFile)}, process.argv.slice(2).join("\\n") + "\\n");\n`,
      "utf8",
    )

    const runPublish = (overrides: Record<string, string>) => {
      const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(publishStep?.run)], {
        cwd: scratch,
        env: {
          ...process.env,
          STANDARDS_CLI: stubCli,
          GATE_RESULT: "success",
          CLASSIFY_RESULT: "success",
          RELEASE_SMOKE_RESULT: "skipped",
          ARTIFACTS_RESULT: "success",
          CORE_RESULT: "success",
          PROGRAM_SMOKE_RESULT: "success",
          BROWSER_PARALLEL_RESULT: "success",
          BROWSER_WEBKIT_RESULT: "success",
          RUST_SDK_RESULT: "success",
          RELAY_SERVER_RESULT: "success",
          WAFFLIFY_RESULT: "success",
          PR_DRAFT: "false",
          IS_FORK: "false",
          STANDARDS_REPORT_DIR: join(scratch, "report"),
          ...overrides,
        },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      return readFileSync(outFile, "utf8").trim().split("\n")
    }

    expect(runPublish({})).toEqual(["report", "--status", "success", "--comment"])
    expect(runPublish({ GATE_RESULT: "failure" })).toEqual([
      "report",
      "--status",
      "failure",
      "--comment",
    ])
    expect(runPublish({ GATE_RESULT: "skipped" })).toEqual([
      "report",
      "--status",
      "failure",
      "--comment",
    ])
    expect(runPublish({ RELEASE_SMOKE_RESULT: "cancelled" })).toEqual([
      "report",
      "--status",
      "cancelled",
    ])
    expect(runPublish({ GATE_RESULT: "cancelled" })).toEqual(["report", "--status", "cancelled"])
    expect(runPublish({ GATE_RESULT: "success", PROGRAM_SMOKE_RESULT: "cancelled" })).toEqual([
      "report",
      "--status",
      "cancelled",
    ])
    expect(runPublish({ IS_FORK: "true" })).toEqual(["report", "--status", "success"])
    expect(runPublish({ GATE_RESULT: "failure", PR_DRAFT: "true" })).toEqual([
      "report",
      "--status",
      "failure",
    ])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the Core job runs the Node host conformance cases against its packed archive when runtime inputs change", () => {
  expect(NODE_HOST_CASES).toEqual([
    "worker-scope",
    "first-spawn-loads-process-code",
    "program-output",
    "host-mount",
    "process-groups",
    "tty",
    "independent-runtimes",
    "missing-worker-source",
    "boot-clock",
    "worker-release",
  ])
  const packageScripts = record(
    record(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).scripts,
  )
  expect(String(packageScripts.pack)).toContain("--destination .build/pack")
  const download = coreSteps.findIndex(isArchiveDownload)
  const node = coreSteps.findIndex((step) => step.uses === "./.github/actions/setup-tools")
  const packCheck = coreSteps.findIndex((step) => step.run === packCheckCommand)
  const authority = coreSteps.findIndex((step) =>
    stringField(step.run).includes("packages/waffle/scripts/test-installed.ts"),
  )
  const conformance = coreSteps.findIndex((step) =>
    stringField(step.run).includes(
      'bun run --cwd packages/waffle test:node-host --archive "$RUNTIME_ARCHIVE"',
    ),
  )
  expect(node).toBeGreaterThanOrEqual(0)
  expect(record(coreSteps[node]?.with)["node-version"]).toBe("${{ env.NODE_VERSION }}")
  expect(record(workflow.env).NODE_VERSION).toBe("26.14.0")
  expect(download).toBeGreaterThanOrEqual(0)
  expect(packCheck).toBeGreaterThan(download)
  expect(authority).toBeGreaterThan(download)
  expect(conformance).toBeGreaterThan(packCheck)
  // Every check of the installed package reads the one downloaded archive.
  for (const step of [packCheck, authority, conformance])
    expect(record(coreSteps[step]?.env).RUNTIME_ARCHIVE).toBe(runtimeArchive)
  expect(coreSteps[conformance]?.if).toBe("needs.artifacts.outputs.node_host == 'true'")
  for (const path of [
    "packages/waffle/adapter/node-workers.ts",
    "packages/waffle/support.ts",
    "packages/waffle/core/worker-post.ts",
    "packages/waffle/browser/fs-worker.ts",
    "packages/waffle/proc/owner/service.ts",
    "packages/waffle/vfs/worker/kernel-worker.ts",
    "packages/waffle/adapter/node-fs-worker.ts",
    "packages/waffle/adapter/node-host-mounts.ts",
    "packages/waffle/tests/node-host/host-directory.ts",
    "packages/waffle/tests/node-host/runner.ts",
    "packages/waffle/tests/fixtures/tty-e2e.ts",
    "packages/waffle/tests/fixtures/process-groups-guests.ts",
    "packages/waffle/package.json",
    "packages/waffle/build.ts",
  ])
    expect(selected("node_host", path), path).toBe(true)
  for (const path of ["README.md", "docs/architecture.md", "packages/waffle/tests/vfs.test.ts"])
    expect(selected("node_host", path), path).toBe(false)
  expect(runCentralSelect({ P_NODE_HOST: "false" }).node_host).toBe("false")
  expect(runCentralSelect({ P_NODE_HOST: "true" }).node_host).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_NODE_HOST: "" }).node_host).toBe("true")
})

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url))

/**
 * Real paths, relative to the repository root, of the `entries` and every file they import
 * transitively. Path filters and hashFiles see a symlink's target, never the link, so the closure
 * resolves each one and, as Node does, resolves its imports from the target's directory. An
 * import that resolves to nothing fails instead of being skipped. As loadStockLocks's resolve hook
 * (tools/program-wasi-locks.ts) does, a relative `.js` missing under Waffle's runtime source
 * resolves to its `.ts` sibling. With `dynamic: false` it follows only static imports, for a
 * driver whose `import()` loads code only on a path CI does not run.
 */
function importClosure(entries: readonly string[], { dynamic = true } = {}): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const seen = new Set<string>()
  const pending = entries.map((entry) => join(repositoryRoot, entry))
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const real = realpathSync(file)
    if (seen.has(real)) continue
    seen.add(real)
    // Data files such as JSON fixtures are inputs, not modules with imports of their own.
    if (!/\.[cm]?[jt]s$/.test(real)) continue
    const imports = transpiler
      .scanImports(readFileSync(real, "utf8"))
      .filter((entry) => entry.path.startsWith("."))
      .filter((entry) => dynamic || entry.kind !== "dynamic-import")
    for (const { path } of imports) {
      const target = resolveImport(real, path)
      if (target === undefined)
        throw new Error(`${relative(repositoryRoot, real)}: unresolved ${path}`)
      pending.push(target)
    }
  }
  return Array.from(seen, (path) => relative(repositoryRoot, path)).toSorted()
}

const runtimeSource = join(repositoryRoot, "packages/waffle/")

function resolveImport(importer: string, path: string): string | undefined {
  const target = resolve(dirname(importer), path)
  if (existsSync(target)) return target
  if (!importer.startsWith(runtimeSource) || !path.endsWith(".js")) return undefined
  const source = `${target.slice(0, -".js".length)}.ts`
  return existsSync(source) ? source : undefined
}

test("one composite action owns the patched libc cache for every job that restores it", () => {
  const libcCache = programSmokeSteps.find(
    (step) => step.name === "Cache singular patched libc for guest programs",
  )
  expect(libcCache?.uses).toBe("./.github/actions/wasi-libc-cache")
  expect(libcCache?.if).toBeUndefined()
  const libcAction = readFileSync(
    new URL("../../../.github/actions/wasi-libc-cache/action.yml", import.meta.url),
    "utf8",
  )
  expect(libcAction).toContain("key: wasi-libc-35.0-runner-temp-v1-")
  expect(libcAction).toContain("'packages/waffle/cmake/**'")
  expect(libcAction).toContain("'tools/wasi-cxx-sysroot-outputs.txt'")
  expect(selected("program_sdk", ".github/actions/wasi-libc-cache/action.yml")).toBe(true)
})

test("test:libc runs the pinned libc oracle fixtures under Node after the browser engines", () => {
  expect(NODE_HOST_LIBC_FIXTURES).toEqual([
    "libc-process",
    "libc-posix-spawn-exec",
    "libc-posix-wiring",
    "libc-proc",
    "libc-pipe-fstat",
    "libc-fifo-reopen",
    "libc-descriptor-io",
    "libc-pipe-writable",
    "libc-pipe-handoff",
    "libc-socket-poll",
    "libc-socket-unconnected",
    "libc-socket-refused-connect",
    "libc-poll-fd-state",
    "libc-memfd-seals",
    "libc-linux-events",
    "libc-opath-parity",
    "libc-statfs-parity",
    "libc-signals-parity",
    "libc-clock-parity",
    "libc-resource-limits",
    "libc-ppoll",
    "libc-sched-parity",
    "libc-sjlj",
    "s1b-signal-dispatch",
    "s2a-sigchld-waitid",
    "s2b-sigpipe",
    "s3-timers-sleep",
    "sigtimedwait-guest",
  ])
  const hostOnly: Array<(typeof HostCwd)[keyof typeof HostCwd]> = [
    "host-posix-wiring",
    "host-descriptor-io",
    "host-pipe",
    "host-fifo",
  ]
  expect(Object.values(HostCwd)).toEqual(hostOnly)
  const expected: typeof NODE_HOST_LIBC_CASES = Array.from(NODE_HOST_LIBC_FIXTURES)
  expect(NODE_HOST_LIBC_CASES).toEqual(
    expected.concat(process.platform === "linux" ? hostOnly : [], "worker-release"),
  )
  // The job that runs test:libc installs the pinned Node line the Node leg requires.
  const node = browserWebkitSteps.findIndex((step) => step.uses === "./.github/actions/setup-tools")
  const libc = browserWebkitSteps.findIndex((step) => step.run === "bun run test:libc")
  expect(node).toBeGreaterThanOrEqual(0)
  expect(record(browserWebkitSteps[node]?.with)["node-version"]).toBe("${{ env.NODE_VERSION }}")
  expect(libc).toBeGreaterThan(node)
  // The Node leg's inputs select the libc gate, so a Node host change reruns it.
  for (const path of [
    "packages/waffle/adapter/node-workers.ts",
    "packages/waffle/build.ts",
    "packages/waffle/adapter/node-fs-worker.ts",
    "packages/waffle/adapter/node-host-mounts.ts",
    "packages/waffle/tests/node-host/host-directory.ts",
    "packages/waffle/tests/node-host/runner.ts",
    "packages/waffle/tests/node-host/cases.ts",
    "packages/waffle/tests/fixtures/libc-pipe-fstat.c",
    "packages/waffle/tests/fixtures/libc-pipe-fstat.expected",
    "packages/waffle/tests/fixtures/libc-pipe-handoff.c",
    "packages/waffle/tests/fixtures/libc-pipe-handoff.expected",
    "packages/waffle/tests/linux-parity-devpts.ts",
    "packages/waffle/tests/linux-parity-libc-build.ts",
    "packages/waffle/tests/linux-parity-libc.test.ts",
    "packages/waffle/tests/linux-parity-libc-browser-runner.ts",
    "packages/waffle/tests/popen-libc-build.ts",
    "packages/waffle/tests/popen-libc.test.ts",
    "packages/waffle/tests/popen-libc-browser-runner.ts",
    "packages/waffle/tests/fixtures/libc-popen.c",
    "packages/waffle/tests/fixtures/libc-popen.expected",
  ])
    expect(selected("libc", path), path).toBe(true)
  // test:libc passes the browser engines and Node the same list, and the Node run refuses any other.
  expect(workerOracleFixtureArgs()).toEqual(
    NODE_HOST_LIBC_FIXTURES.flatMap((name) => ["--fixture", name]),
  )
})

test("the browser models that tests share with the simulator are checked and used on every change", () => {
  // Core has no path filter, so an edit to the models alone still runs every unit test.
  expect(filters).not.toHaveProperty("core")
  const tests = coreSteps.find((step) => step.name === packageTestsStepName)
  expect(tests?.if).toBeUndefined()
  const quality = coreSteps.find((step) => stringField(step.run).endsWith("waffle quality"))
  expect(quality?.run).toBe("bun run --cwd packages/waffle quality")
  expect(quality?.if).toBeUndefined()
  expect(importClosure(["packages/waffle/tests/origin-locks.test.ts"])).toContain(
    "tools/waffle-sim/origin/locks.ts",
  )
})
