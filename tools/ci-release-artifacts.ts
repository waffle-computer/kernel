/**
 * Puts the modules that CI built and tested into the package, for a release. They come from the run that `release verify` has
 * accepted as proof, and from the attempt that it has accepted: whoever starts the run again makes artifacts of the same names.
 *
 * GitHub's own action can't do that, because it only sees the newest artifact of each name.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { BuiltWasm } from "../packages/waffle/tooling/built-wasm.ts"
import { KERNEL, WAFFLIFY } from "../packages/waffle/tooling/program-tools-package.ts"

/** The job of `ci.yml` that uploads them, as a run of `ci-main.yml` calls it. */
export const producerJob = "checks / Shared CI artifacts"
export const releaseArtifacts: readonly { readonly name: string; readonly built: BuiltWasm }[] = [
  { name: "waffle-wafflify-wasm", built: WAFFLIFY },
  { name: "waffle-kernel-wasm", built: KERNEL },
]
/** How long GitHub keeps them when a run on main has made them. The proof may be that old when nothing was merged for long. */
export const keptDays = 90
/** GitHub repeats the jobs of a run only for so long after its start. */
const repeatDays = 30
const limitMs = 60_000
const pageSize = 100

/** What `release verify` says about the run. */
export interface ProvenRun {
  readonly runId: number
  readonly attempt: number
}
interface Job {
  name: string
  conclusion: string | null
  started_at: string
  completed_at: string
}
export interface Artifact {
  id: number
  name: string
  expired: boolean
  digest: string | null
  created_at: string
}
/** Answers what `GET /repos/OWNER/NAME/actions/` and this path has. */
export type ReadActions = (path: string) => Promise<unknown>

/**
 * The artifacts that the accepted attempt has used. An attempt that repeats only some jobs still lists the others, with the
 * times of the attempt that they ran in, and it uses their artifacts.
 */
export async function provenArtifacts(
  { runId, attempt }: ProvenRun,
  names: readonly string[],
  read: ReadActions,
): Promise<readonly Artifact[]> {
  const { jobs } = (await read(`runs/${runId}/attempts/${attempt}/jobs?per_page=${pageSize}`)) as {
    jobs: Job[]
  }
  const producers = jobs.filter(({ name }) => name === producerJob)
  const [producer] = producers
  assert.ok(
    producer && producers.length === 1 && producer.conclusion === "success",
    `Attempt ${attempt} of CI run ${runId} has no successful job "${producerJob}".`,
  )
  const isProven = ({ created_at }: Artifact): boolean =>
    Date.parse(created_at) >= Date.parse(producer.started_at) &&
    Date.parse(created_at) <= Date.parse(producer.completed_at)
  return Promise.all(
    names.map(async (name) => {
      const query = new URLSearchParams({ name, per_page: String(pageSize) })
      const { artifacts } = (await read(`runs/${runId}/artifacts?${query}`)) as {
        artifacts: Artifact[]
      }
      const found = artifacts.filter((artifact) => artifact.name === name && isProven(artifact))
      assert.ok(found.length <= 1, `CI run ${runId} has several artifacts ${name} in one attempt.`)
      const [artifact] = found
      if (!artifact || artifact.expired)
        throw new Error(
          `The artifact ${name} of attempt ${attempt} of CI run ${runId} is gone. GitHub keeps it for ${keptDays} days. ` +
            `If that run began less than ${repeatDays} days ago, re-run its job "${producerJob}", wait until the whole run ` +
            "has passed, and then re-run all jobs of this Release run. Otherwise this version can't be published any more: " +
            "merge a change with a changeset, wait until Main CI has passed for it, and release the next version.",
        )
      return artifact
    }),
  )
}

/** Unpacks the files of one group, and no others, after comparing the archive with GitHub's digest. */
export function unpack(
  archive: Uint8Array,
  digest: string | null,
  built: BuiltWasm,
  root: string,
): void {
  const actual = `sha256:${createHash("sha256").update(archive).digest("hex")}`
  assert.equal(actual, digest, `${built.name} artifact digest mismatch`)
  const scratch = mkdtempSync(join(tmpdir(), "waffle-release-artifact-"))
  try {
    const file = join(scratch, "artifact.zip")
    writeFileSync(file, archive)
    const files = built.modules.concat(built.checksums, built.inputHash)
    const folder = join(root, built.folder)
    execFileSync("unzip", ["-q", "-o", file, ...files, "-d", folder], { stdio: "inherit" })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CI_RUN, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env
  const run = JSON.parse(CI_RUN ?? "{}") as ProvenRun
  assert.ok(Number.isSafeInteger(run.runId) && Number.isSafeInteger(run.attempt), "Set CI_RUN")
  const get = async (path: string): Promise<Response> => {
    const response = await fetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/${path}`,
      {
        headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
        signal: AbortSignal.timeout(limitMs),
      },
    )
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${path}`)
    return response
  }
  const root = resolve(import.meta.dirname, "../packages/waffle")
  const artifacts = await provenArtifacts(
    run,
    releaseArtifacts.map(({ name }) => name),
    async (path) => (await get(path)).json(),
  )
  for (const [index, { built }] of releaseArtifacts.entries()) {
    const { id, name, digest } = artifacts[index]!
    const archive = await get(`artifacts/${id}/zip`)
    unpack(new Uint8Array(await archive.arrayBuffer()), digest, built, root)
    console.log(`${name}: artifact ${id} of CI run ${run.runId}, attempt ${run.attempt}, ${digest}`)
  }
}
