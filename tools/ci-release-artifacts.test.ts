import { YAML } from "bun"
import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { KERNEL } from "../packages/waffle/tooling/program-tools-package.ts"
import {
  type Artifact,
  keptDays,
  producerJob,
  provenArtifacts,
  unpack,
} from "./ci-release-artifacts.ts"

const scratch = mkdtempSync(join(tmpdir(), "waffle-release-artifacts-test-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const run = { runId: 7, attempt: 1 }
const name = "waffle-kernel-wasm"
const at = (time: string) => `2027-01-01T${time}Z`
const producer = (from: string, to: string, conclusion = "success") => ({
  name: producerJob,
  conclusion,
  started_at: at(from),
  completed_at: at(to),
})
const artifact = (id: number, time: string, expired = false): Artifact => ({
  id,
  name,
  expired,
  digest: "sha256:0",
  created_at: at(time),
})
const first = producer("03:23:53", "03:24:38")
const second = producer("04:04:22", "04:05:56")

const ask = (jobs: readonly object[], artifacts: readonly Artifact[], attempt = 1) =>
  provenArtifacts({ ...run, attempt }, [name], async (path) => {
    if (path === `runs/7/attempts/${attempt}/jobs?per_page=100`) return { jobs }
    expect(path).toBe(`runs/7/artifacts?name=${name}&per_page=100`)
    return { artifacts }
  })

describe("the artifacts of a proven CI run", () => {
  const both = [artifact(2, "04:05:35"), artifact(1, "03:24:18")]

  test("are those of the attempt that was accepted, also when there is a newer one", async () => {
    expect(await ask([first], both)).toEqual([both[1]!])
    expect(await ask([second], both, 2)).toEqual([both[0]!])
  })

  test("are those of an earlier attempt when the accepted one has only repeated other jobs", async () => {
    expect(await ask([first], [artifact(1, "03:24:18")], 2)).toEqual([artifact(1, "03:24:18")])
  })

  test("are never taken from another attempt, and the error says what to do", async () => {
    const gone = [[], [artifact(2, "04:05:35")], [artifact(1, "03:24:18", true)]]
    for (const artifacts of gone)
      await expect(ask([first], artifacts)).rejects.toThrow(
        `waffle-kernel-wasm of attempt 1 of CI run 7 is gone. GitHub keeps it for ${keptDays} days.`,
      )
  })

  // Only the producer, because CI would classify a release commit anew and may then give it the short run. And once GitHub
  // repeats nothing, `release verify` still accepts the old run for this commit, so only another commit can be released.
  test("name both ways on when they are gone, before and after GitHub stops repeating the run", async () => {
    const message = await ask([first], []).then(
      () => "",
      (error: Error) => error.message,
    )
    const [soon, late, ...more] = message.split(" Otherwise ")
    expect(more).toEqual([])
    expect(soon).toContain(`less than 30 days ago, re-run its job "${producerJob}"`)
    expect(soon).toEndWith("then re-run all jobs of this Release run.")
    expect(late).toContain("merge a change with a changeset")
    expect(late).toEndWith("release the next version.")
    expect(late).not.toContain("re-run")
  })

  test("need exactly one successful job that made them", async () => {
    for (const jobs of [[], [first, first], [producer("03:23:53", "03:24:38", "failure")]])
      await expect(ask(jobs, both)).rejects.toThrow("has no successful job")
  })

  test("come from the job that uploads them", () => {
    const jobsOf = (file: string) =>
      (
        YAML.parse(
          readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"),
        ) as { jobs: Record<string, { name?: string; uses?: string }> }
      ).jobs
    const [caller] = Object.entries(jobsOf("ci-main.yml")).find(
      ([, job]) => job.uses === "./.github/workflows/ci.yml",
    )!
    expect(`${caller} / ${jobsOf("ci.yml").artifacts!.name}`).toBe(producerJob)
  })
})

describe("unpacking", () => {
  const files = KERNEL.modules.concat(KERNEL.checksums, KERNEL.inputHash)
  const zip = (folder: string, names: readonly string[]) => {
    const from = join(scratch, folder)
    mkdirSync(from)
    for (const file of names) writeFileSync(join(from, file), `new ${file}`)
    execFileSync("python3", ["-I", "-m", "zipfile", "-c", "../archive.zip", ...names], {
      cwd: from,
    })
    return new Uint8Array(readFileSync(join(scratch, "archive.zip")))
  }
  const digestOf = (bytes: Uint8Array) =>
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`

  test("puts in the files of the group and nothing else, over older ones", () => {
    const archive = zip("more", files.concat("package.json"))
    const root = join(scratch, "package")
    mkdirSync(join(root, KERNEL.folder), { recursive: true })
    writeFileSync(join(root, KERNEL.folder, files[0]!), "old")
    unpack(archive, digestOf(archive), KERNEL, root)
    expect(readdirSync(join(root, KERNEL.folder)).toSorted()).toEqual(files.toSorted())
    expect(readFileSync(join(root, KERNEL.folder, files[0]!), "utf8")).toBe(`new ${files[0]}`)
  })

  test("refuses another digest, a missing digest and an archive without one of the files", () => {
    const archive = zip("fewer", files.slice(1))
    const root = join(scratch, "refused")
    mkdirSync(join(root, KERNEL.folder), { recursive: true })
    for (const digest of [null, digestOf(new Uint8Array(1))])
      expect(() => unpack(archive, digest, KERNEL, root)).toThrow("Kernel artifact digest mismatch")
    expect(() => unpack(archive, digestOf(archive), KERNEL, root)).toThrow()
  })
})
