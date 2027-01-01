// Imported by tooling/ci-paths.test.ts. Checks the handoff without a Rust installation.
import { TOML, YAML } from "bun"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { keptDays, releaseArtifacts } from "../../../tools/ci-release-artifacts.ts"
import type { BuiltWasm } from "../tooling/built-wasm.ts"
import { KERNEL, WAFFLIFY } from "../tooling/program-tools-package.ts"

interface Step {
  id?: string
  env?: Record<string, string>
  uses?: string
  if?: string
  run?: string
  with?: Record<string, unknown>
}
interface Job {
  needs?: string
  if?: string
  steps: Step[]
}

const repository = resolve(import.meta.dir, "../../..")
const read = (path: string) => readFileSync(resolve(repository, path), "utf8")
const jobsOf = (name: string) =>
  (YAML.parse(read(`.github/workflows/${name}.yml`)) as { jobs: Record<string, Job> }).jobs
const jobs = jobsOf("ci")
const producer = jobs.artifacts!.steps
const releaseJobs = jobsOf("release")
const releasePack = releaseJobs.pack!.steps
/** How CI hands on one group of modules that only a Rust compiler can make. */
interface Handoff {
  readonly built: BuiltWasm
  readonly install: string
  readonly artifact: string
  readonly script: string
  /** What the steps are called that others ask for. */
  readonly key: string
  readonly cached: string
  readonly prebuilt: string
  /** Which commands of a job need the modules. */
  readonly users: RegExp
  readonly consumers: readonly string[]
}
const PREPARING = ["core", "program-smoke", "browser-parallel", "browser-webkit", "rust-sdk"]
const HANDOFFS: readonly Handoff[] = [
  {
    built: WAFFLIFY,
    install: "./.github/actions/wafflify-wasm",
    artifact: "waffle-wafflify-wasm",
    script: "node packages/waffle/scripts/build-wafflify.ts",
    key: "wafflify-key",
    cached: "wafflify-artifact",
    prebuilt: "WAFFLE_WAFFLIFY_PREBUILT",
    users: /prepare:package|wafflify-wasm\.test\.ts|tests\/kernel\/worker/,
    consumers: PREPARING.concat("wafflify", "kernel-core"),
  },
  {
    built: KERNEL,
    install: "./.github/actions/kernel-wasm",
    artifact: "waffle-kernel-wasm",
    script: "node packages/waffle/scripts/build-kernel-files.ts",
    key: "kernel-key",
    cached: "kernel-artifact",
    prebuilt: "WAFFLE_KERNEL_PREBUILT",
    users: /prepare:package|tests\/kernel\/run\.ts/,
    consumers: PREPARING.concat("kernel-core"),
  },
]
const directoryOf = ({ built }: Handoff): string => `packages/waffle/${built.folder}`
const pathsOf = (handoff: Handoff): string[] => {
  const { modules, checksums, inputHash } = handoff.built
  return modules.concat(checksums, inputHash).map((file) => `${directoryOf(handoff)}/${file}`)
}
const verifies = ({ script, prebuilt }: Handoff): string =>
  `${script} --verify\necho '${prebuilt}=1' >> "$GITHUB_ENV"`
const misses = ({ cached }: Handoff): string => `steps.${cached}.outputs.cache-hit != 'true'`
const wasm = "wasm32-unknown-unknown"

function exactlyOne(steps: readonly Step[], match: (step: Step) => boolean) {
  const found = steps.filter(match)
  expect(found).toHaveLength(1)
  return found[0]!
}

function cache(steps: readonly Step[], handoff: Handoff) {
  const paths = pathsOf(handoff)
  const key = exactlyOne(steps, (step) => step.id === handoff.key)
  expect(key.if).toBeUndefined()
  expect(key.run).toBe(`${handoff.script} --cache-key >> "$GITHUB_OUTPUT"`)
  const entry = exactlyOne(
    steps,
    (step) =>
      String(step.with?.path).includes(paths[0]!) &&
      step.uses?.startsWith("actions/cache") === true,
  )
  expect(entry.if).toBeUndefined()
  expect(steps.indexOf(entry)).toBeGreaterThan(steps.indexOf(key))
  expect(entry.with?.key).toBe(`\${{ steps.${handoff.key}.outputs.key }}`)
  expect(entry.with?.["restore-keys"]).toBeUndefined()
  expect(String(entry.with?.path).trim().split("\n")).toEqual(paths)
  return entry
}

test("the producers have the toolchain that the repository pins", () => {
  const toolchain = TOML.parse(read("rust-toolchain.toml")) as {
    toolchain: { channel: string; targets: string[] }
  }
  expect(toolchain.toolchain.targets).toContain("wasm32-wasip1")
  expect(toolchain.toolchain.targets).toContain(wasm)
  const rust = exactlyOne(producer, (step) => step.with?.targets === wasm)
  expect(rust.with?.toolchain).toBe(toolchain.toolchain.channel)
  expect(rust.if).toBe(HANDOFFS.map(misses).join(" || "))
  const rustCache = exactlyOne(
    jobs.wafflify!.steps,
    (step) => step.uses === "./.github/actions/main-cache",
  )
  for (const member of ["wafflify", "wafflify-cli", "wafflify-wasm"])
    expect(rustCache.with?.key).toContain(`crates/${member}/**`)
})

describe.each(HANDOFFS)("$built.name", (handoff) => {
  const { artifact, cached, consumers, install, script, users } = handoff
  const verify = `${script} --verify`

  test("has one cold producer, which checks both what it builds and what the cache had before it uploads that", () => {
    // Dispatch must reach the cache producer even when the selected commit is a release.
    expect(jobs.artifacts!.needs).toBe("classify")
    expect(jobs.artifacts!.if).toContain("needs.classify.outputs.fast_path != 'true'")
    const smoke = jobs["release-smoke"]!.steps
    expect(smoke.some((step) => step.uses === install || step.run === script)).toBe(false)
    expect(smoke.some((step) => step.run?.includes("prepare:package"))).toBe(false)
    const entry = cache(producer, handoff)
    expect(entry.id).toBe(cached)
    expect(entry.uses).toBe("actions/cache@v4")
    const rust = exactlyOne(producer, (step) => step.with?.targets === wasm)
    const compile = exactlyOne(producer, (step) => step.run === script)
    expect(compile.if).toBe(misses(handoff))
    const check = exactlyOne(producer, (step) => step.run === verify)
    const upload = exactlyOne(producer, (step) => step.with?.name === artifact)
    expect(check.if).toBeUndefined()
    expect(upload.if).toBeUndefined()
    expect(upload.uses).toBe("actions/upload-artifact@v4")
    expect(upload.with?.path).toBe(entry.with?.path)
    expect(upload.with?.["if-no-files-found"]).toBe("error")
    // A release may come long after the last CI run on main, and GitHub repeats no run that is older than 30 days.
    expect(upload.with?.["retention-days"]).toBe(
      `\${{ github.ref == 'refs/heads/main' && ${keptDays} || 7 }}`,
    )
    const order = [entry, rust, compile, check, upload].map((step) => producer.indexOf(step))
    expect(order).toEqual(order.toSorted((a, b) => a - b))
  })

  test("comes once to each job that needs it, before anything is installed", () => {
    const action = YAML.parse(read(`${install}/action.yml`)) as { runs: Job }
    const [transfer, check] = action.runs.steps
    expect(action.runs.steps).toHaveLength(2)
    expect(transfer?.uses).toBe("actions/download-artifact@v4")
    expect(transfer?.with).toEqual({ name: artifact, path: directoryOf(handoff) })
    expect(transfer?.if).toBeUndefined()
    expect(check?.if).toBeUndefined()
    expect(check?.run?.trim()).toBe(verifies(handoff))
    const found: string[] = []
    for (const [name, { steps }] of Object.entries(jobs)) {
      const use = steps.findIndex((step) => users.test(step.run ?? ""))
      const copies = steps.filter((step) => step.uses === install)
      const makes = steps.some((step) => step.with?.name === artifact || step.run === script)
      expect(makes, name).toBe(name === "artifacts")
      expect(copies, name).toHaveLength(Number(use !== -1))
      if (use === -1) continue
      found.push(name)
      expect(copies[0]!.if, name).toBeUndefined()
      const index = steps.indexOf(copies[0]!)
      expect(index, name).toBeLessThan(use)
      const installRoot = steps.findIndex(
        (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
      )
      if (installRoot !== -1) expect(index, name).toBeLessThan(installRoot)
    }
    expect<readonly string[]>(found).toEqual(consumers)
  })

  test("is what CI has checked in a release, which never builds it anew", () => {
    const fetched = exactlyOne(
      releasePack,
      (step) => step.run === "node tools/ci-release-artifacts.ts",
    )
    expect(fetched.if).toBeUndefined()
    expect(fetched.env).toEqual({ CI_RUN: "${{ needs.qualify.outputs.ci_run }}" })
    expect(releaseArtifacts).toContainEqual({ name: artifact, built: handoff.built })
    const check = exactlyOne(releasePack, (step) => step.run?.trim() === verifies(handoff))
    expect(check.if).toBeUndefined()
    expect(releasePack.indexOf(check)).toBeGreaterThan(releasePack.indexOf(fetched))
    const installRoot = releasePack.findIndex((step) => step.run?.startsWith("bun install"))
    expect(releasePack.indexOf(check)).toBeLessThan(installRoot)
    const packStep = exactlyOne(
      releasePack,
      (step) =>
        step.run?.includes("bun scripts/publish-runtime.ts --pack-dir .build/runtime-npm") === true,
    )
    expect(releasePack.indexOf(packStep)).toBeGreaterThan(installRoot)
    const isBuild = (step: Step): boolean => step.run === script
    for (const [name, job] of Object.entries(releaseJobs))
      expect(job.steps.some(isBuild), name).toBe(false)
  })
})

const mainCache = "./.github/actions/main-cache"
/** Every step that reads or writes a cache, also inside the repository's own actions. */
function cacheSteps(steps: readonly Step[]): readonly Step[] {
  return steps.flatMap((step) => {
    const uses = step.uses ?? ""
    if (uses === mainCache || uses.startsWith("actions/cache")) return [step]
    if (!uses.startsWith("./")) return []
    return cacheSteps((YAML.parse(read(`${uses}/action.yml`)) as { runs: Job }).runs.steps)
  })
}

// GitHub drops what was read least recently once the repository's caches are too large, and a release can't wait for that.
test("a release needs nothing from the cache", () => {
  const replaceable = [
    "~/.bun/install/cache",
    "~/.cargo/registry",
    "~/.cargo/git",
    "${{ runner.temp }}/github-release-assets",
    "packages/waffle-relay/server/target",
  ]
  const caches = cacheSteps(Object.values(releaseJobs).flatMap((job) => job.steps))
  expect(caches.some((step) => step.uses === mainCache)).toBe(true)
  for (const { with: entry } of caches) {
    expect(entry).not.toHaveProperty("fail-on-cache-miss")
    for (const path of String(entry?.path).trim().split("\n")) expect(replaceable).toContain(path)
  }
})
