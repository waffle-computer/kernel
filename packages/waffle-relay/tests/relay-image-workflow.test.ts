import { YAML } from "bun"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

interface Step {
  if?: string
  id?: string
  name?: string
  run?: string
  uses?: string
  env?: Record<string, string>
  with?: Record<string, string>
}

interface Workflow {
  on: Record<string, unknown>
  env: Record<string, string>
  jobs: Record<string, { if: string; permissions?: Record<string, string>; steps: Step[] }>
}

function workflow(file: string): Workflow {
  return YAML.parse(
    readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), "utf8"),
  ) as Workflow
}

const image = workflow("relay-image.yml")
const publish = image.jobs.publish!
const releaseWorkflow = workflow("release.yml")
const buildBinaries = releaseWorkflow.jobs["build-binaries"]!
const attachBinaries = releaseWorkflow.jobs["attach-binaries"]!

test("only a dispatch on canonical main can run the image publisher", () => {
  expect(image.env.IMAGE).toBe("ghcr.io/waffle-computer/waffle-relay")
  expect(Object.keys(image.on)).toEqual(["workflow_dispatch"])
  expect(Object.keys(image.jobs)).toEqual(["publish"])
  expect(publish.if).toBe(
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.repository == 'waffle-computer/kernel'",
  )
  expect(publish.permissions).toEqual({
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  })
  const guard = publish.steps[0]
  expect(guard?.name).toBe("Require the exact canonical ref and repository")
  expect(publish.steps[1]?.with?.ref).toBe("${{ github.sha }}")
  for (const [ref, repository, allowed] of [
    ["refs/heads/main", "waffle-computer/kernel", true],
    ["refs/heads/Main", "waffle-computer/kernel", false],
    ["refs/heads/main", "fork/waffle", false],
    ["refs/heads/main", "Waffle-Computer/Kernel", false],
  ] as const) {
    const result = Bun.spawnSync(["bash", "-e", "-c", String(guard?.run)], {
      env: { ...process.env, GITHUB_REF: ref, GITHUB_REPOSITORY: repository },
    })
    expect(result.exitCode === 0, `${ref} in ${repository}`).toBe(allowed)
  }
})

test("smoke and publication use the same manifest digest", () => {
  const steps = publish.steps
  const index = (name: string) => steps.findIndex((step) => step.name === name)
  const build = steps.findIndex((step) => step.id === "image")
  const smoke = index("Run the smoke rows on the image digest")
  const push = index("Push the tested OCI archive by digest")
  const attest = steps.findIndex((step) => step.uses?.startsWith("actions/attest@"))
  const readback = index("Pull anonymously and verify the published digest")
  expect(steps.filter((step) => step.run?.includes("scripts/stage-server.ts"))).toHaveLength(1)
  expect(steps[build]?.run).toContain('bun tools/ci-relay-oci.ts build "$STAGE"')
  expect(smoke).toBeGreaterThan(build)
  expect(steps[smoke]?.env?.WAFFLE_RELAY_SERVER_IMAGE).toBe("${{ steps.image.outputs.reference }}")
  expect(steps[smoke]?.run).toContain("bun conformance/run.ts")
  expect(push).toBeGreaterThan(smoke)
  expect(steps[push]?.env?.DIGEST).toBe("${{ steps.image.outputs.digest }}")
  expect(steps[push]?.run).toContain("skopeo copy --preserve-digests")
  expect(steps[push]?.run).toContain('"oci-archive:$STAGE/image.tar" "docker://$IMAGE@$DIGEST"')
  expect(attest).toBeGreaterThan(push)
  expect(steps[attest]?.with).toMatchObject({
    "subject-name": "${{ env.IMAGE }}",
    "subject-digest": "${{ steps.image.outputs.digest }}",
    "push-to-registry": true,
  })
  // actions/attest reads registry credentials only from $HOME/.docker/config.json, never from
  // DOCKER_CONFIG, so its HOME must hold the push step's login; the readback stays anonymous.
  expect(steps[attest]?.env?.HOME).toBe("${{ env.STAGE }}/home")
  expect(steps[push]?.env?.DOCKER_CONFIG).toBe(`${steps[attest]?.env?.HOME}/.docker`)
  expect(steps[readback]?.env?.HOME).toBeUndefined()
  expect(steps[readback]?.env?.DOCKER_CONFIG).toBeUndefined()
  expect(readback).toBeGreaterThan(attest)
  expect(steps[readback]?.env?.DIGEST).toBe("${{ steps.image.outputs.digest }}")
  expect(steps[readback]?.run).toContain('bun tools/ci-relay-oci.ts readback "$STAGE" "$reference"')
})

test("the release builds both architectures in parallel with publish and attaches after tag", () => {
  const buildSteps = buildBinaries.steps
  const receipt = buildSteps.findIndex((step) => step.name === "Verify retained runtime receipt")
  const build = buildSteps.findIndex((step) => step.run?.includes("scripts/stage-server.ts"))
  const upload = buildSteps.findIndex((step) => step.id === "upload-assets")
  expect(receipt).toBeGreaterThanOrEqual(0)
  expect(build).toBeGreaterThan(receipt)
  expect(buildSteps[build]?.run).toContain("x86_64-unknown-linux-musl")
  expect(buildSteps[build]?.run).toContain("aarch64-unknown-linux-musl")
  expect(buildSteps[build]?.run).toContain("waffle-relay-dependency-licenses.txt")
  expect(buildSteps[build]?.run).toContain('sha256sum "$inventory" > "$inventory.sha256"')
  expect(upload).toBeGreaterThan(build)

  const attachSteps = attachBinaries.steps
  const download = attachSteps.findIndex((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  )
  const attach = attachSteps.findIndex(
    (step) => step.name === "Attach verified relay release assets and publish release",
  )
  expect(download).toBeGreaterThanOrEqual(0)
  expect(attachSteps[download]?.with?.["digest-mismatch"]).toBe("error")
  expect(attach).toBeGreaterThan(download)
  expect(attachSteps[attach]?.run).toContain("sha256sum --check")
  expect(attachSteps[attach]?.run).toContain('{"draft":false}')
})

const cliArchive = "wafflify-x86_64-unknown-linux-musl.tar.gz"

test("build-binaries tests the extracted CLI against the retained npm archive before upload", () => {
  const steps = buildBinaries.steps
  const stage = steps.findIndex((step) => step.run?.includes("tools/stage-wafflify-release.ts"))
  expect(stage).toBeGreaterThan(
    steps.findIndex((step) => step.run?.includes("scripts/stage-server.ts")),
  )
  expect(stage).toBeLessThan(steps.findIndex((step) => step.id === "upload-assets"))
  const script = String(steps[stage]?.run)
  expect(script).toContain("cargo fetch --locked --manifest-path crates/Cargo.toml")
  expect(script).toContain('bun tools/stage-wafflify-release.ts "$out/assets"')
  expect(script).toContain(`archive=${cliArchive}`)
  expect(script).toContain('sha256sum --check "$archive.sha256"')
  expect(script).toContain('tar -xzf "$out/assets/$archive" -C "$out/cli" wafflify')
  expect(script).toContain(
    'WAFFLIFY_EXECUTABLE="$out/cli/wafflify" bun packages/waffle/tooling/libc/program-sdk-smoke.ts',
  )
  expect(script).toContain('".build/runtime-npm/runtime/runtime-$version.tgz"')
  expect(script).not.toContain("--with-c-build")
  expect(steps.some((step) => step.with?.targets?.includes("x86_64-unknown-linux-musl"))).toBe(true)
  expect(steps.some((step) => step.with?.key?.includes("'crates/Cargo.lock'"))).toBe(true)
})

const localActionPrefix = "./.github/actions/"

function expectPinnedActions(steps: readonly Step[], visited = new Set<string>()): void {
  for (const { uses } of steps) {
    if (!uses) continue
    if (!uses.startsWith(localActionPrefix)) {
      expect(uses).toMatch(/@[a-f0-9]{40}$/)
      continue
    }
    if (visited.has(uses)) continue
    visited.add(uses)
    const action = YAML.parse(
      readFileSync(new URL(`../../../${uses.slice(2)}/action.yml`, import.meta.url), "utf8"),
    ) as { runs: { steps?: Step[] } }
    expectPinnedActions(action.runs.steps ?? [], visited)
  }
}

test("publisher actions and every release job pin remote actions transitively", () => {
  expectPinnedActions(publish.steps)
  for (const [name, job] of Object.entries(releaseWorkflow.jobs)) {
    for (const action of ["wafflify-cli", "program-optimizer"])
      expect(
        job.steps.some((step) => step.uses === localActionPrefix + action),
        `${name}: ${action}`,
      ).toBe(false)
    expectPinnedActions(job.steps)
  }
})

test("all three workflows use the shared relay Cargo cache", () => {
  const ci = workflow("ci.yml").jobs["relay-server"]!
  for (const { steps } of [publish, ci, buildBinaries])
    expect(
      steps.filter((step) => step.uses === "./.github/actions/relay-cargo-cache"),
    ).toHaveLength(1)
  const cache = readFileSync(
    new URL("../../../.github/actions/relay-cargo-cache/action.yml", import.meta.url),
    "utf8",
  )
  expect(cache).toContain("packages/waffle-relay/server/target")
})

interface MockAsset {
  id: number
  name: string
  state: string
  size: number
  digest?: string
}

test("attach-binaries repairs incomplete draft uploads, publishes draft, verifies readback, and rejects mismatches", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-relay-attach-"))
  const assetsDir = join(scratch, "relay-release", "assets")
  mkdirSync(assetsDir, { recursive: true })
  const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

  const x86Archive = "waffle-relay-x86_64-unknown-linux-musl.tar.gz"
  const armArchive = "waffle-relay-aarch64-unknown-linux-musl.tar.gz"
  const inventory = "waffle-relay-dependency-licenses.txt"
  const payloads: readonly (readonly [string, string])[] = [
    [x86Archive, "x86 archive bytes"],
    [armArchive, "arm archive bytes"],
    [inventory, "MIT\n"],
    [cliArchive, "CLI bytes"],
  ]
  const allDigests = new Map<string, string>()
  for (const [file, data] of payloads) {
    const checksum = `${digest(data)}  ${file}\n`
    writeFileSync(join(assetsDir, file), data)
    writeFileSync(join(assetsDir, `${file}.sha256`), checksum)
    allDigests.set(file, `sha256:${digest(data)}`)
    allDigests.set(`${file}.sha256`, `sha256:${digest(checksum)}`)
  }

  const commit = "a".repeat(40)
  const version = "1.2.3"
  const tag = `@waffle-os/relay@${version}`
  const encodedTag = encodeURIComponent(tag)
  const releaseId = 123

  const LIST_ASSETS_MODE = {
    ok: "ok",
    http503: "http-503",
    nonArray: "non-array",
  } as const
  type ListAssetsMode = (typeof LIST_ASSETS_MODE)[keyof typeof LIST_ASSETS_MODE]

  let draft = true
  let targetCommitish = commit
  let nextAssetId = 100
  let remoteAssets: MockAsset[] = []
  let listAssetsMode: ListAssetsMode = LIST_ASSETS_MODE.ok
  let requests: string[] = []

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      if (request.headers.get("Authorization") !== "Bearer test-token") {
        return new Response("unauthorized", { status: 401 })
      }
      if (
        request.method === "GET" &&
        path === `/repos/waffle-computer/kernel/releases/${releaseId}`
      ) {
        return Response.json({
          id: releaseId,
          tag_name: tag,
          target_commitish: targetCommitish,
          draft,
          upload_url: `${url.origin}/uploads/releases/${releaseId}/assets{?name,label}`,
        })
      }
      if (
        request.method === "GET" &&
        path === `/repos/waffle-computer/kernel/releases/${releaseId}/assets`
      ) {
        if (listAssetsMode === LIST_ASSETS_MODE.http503) {
          return new Response("unavailable", { status: 503 })
        }
        if (listAssetsMode === LIST_ASSETS_MODE.nonArray) {
          return Response.json({ message: "unexpected object" })
        }
        return Response.json(remoteAssets)
      }
      if (
        request.method === "DELETE" &&
        path.startsWith("/repos/waffle-computer/kernel/releases/assets/")
      ) {
        const id = Number(path.split("/").at(-1))
        requests.push(`DELETE:${id}`)
        remoteAssets = remoteAssets.filter((asset) => asset.id !== id)
        return new Response(null, { status: 204 })
      }
      if (request.method === "POST" && path === `/uploads/releases/${releaseId}/assets`) {
        const name = url.searchParams.get("name") ?? ""
        const body = new Uint8Array(await request.arrayBuffer())
        requests.push(`UPLOAD:${name}`)
        const asset: MockAsset = {
          id: nextAssetId++,
          name,
          state: "uploaded",
          size: body.byteLength,
          digest: `sha256:${digest(body)}`,
        }
        remoteAssets.push(asset)
        return Response.json(asset, { status: 201 })
      }
      if (
        request.method === "PATCH" &&
        path === `/repos/waffle-computer/kernel/releases/${releaseId}`
      ) {
        const body = (await request.json()) as { draft?: boolean }
        requests.push(`PATCH:draft=${String(body.draft)}`)
        if (body.draft === false) draft = false
        return Response.json({ id: releaseId, tag_name: tag, draft })
      }
      if (
        request.method === "GET" &&
        path === `/repos/waffle-computer/kernel/releases/tags/${encodedTag}`
      ) {
        if (draft) return new Response("not found", { status: 404 })
        return Response.json({ id: releaseId, tag_name: tag, draft, assets: remoteAssets })
      }
      return new Response(`unexpected ${request.method} ${path}`, { status: 404 })
    },
  })

  const attach = attachBinaries.steps.find(
    (step) => step.name === "Attach verified relay release assets and publish release",
  )
  const runAttach = async () => {
    const proc = Bun.spawn(["bash", "-eo", "pipefail", "-c", String(attach?.run)], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        RUNNER_TEMP: scratch,
        GITHUB_API_URL: server.url.origin,
        GITHUB_TOKEN: "test-token",
        GITHUB_REPOSITORY: "waffle-computer/kernel",
        GITHUB_SHA: commit,
        EXPECTED_REPOSITORY: "waffle-computer/kernel",
        EXPECTED_COMMIT: commit,
        EXPECTED_VERSION: version,
        RELEASES_JSON: JSON.stringify({
          "@waffle-os/relay": { tag, releaseId, commit, draft: true, extraTags: [] },
        }),
      },
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  }

  try {
    // 1. Draft with incomplete starter/empty assets and one valid pre-uploaded asset.
    draft = true
    requests = []
    remoteAssets = [
      { id: 20, name: x86Archive, state: "starter", size: 0 },
      { id: 21, name: `${x86Archive}.sha256`, state: "uploaded", size: 0 },
      {
        id: 22,
        name: inventory,
        state: "uploaded",
        size: 4,
        digest: allDigests.get(inventory),
      },
      { id: 23, name: cliArchive, state: "starter", size: 0 },
    ]
    const first = await runAttach()
    expect(first.exitCode, first.stderr).toBe(0)
    expect(draft).toBe(false)
    expect(requests.slice(0, 3)).toEqual(["DELETE:20", "DELETE:21", "DELETE:23"])
    expect(requests.filter((entry) => entry.startsWith("UPLOAD:"))).toHaveLength(7)
    expect(requests).not.toContain(`UPLOAD:${inventory}`)
    expect(requests.at(-1)).toBe("PATCH:draft=false")

    // 2. Idempotent rerun on the published release performs zero writes.
    requests = []
    const rerun = await runAttach()
    expect(rerun.exitCode, rerun.stderr).toBe(0)
    expect(requests).toEqual([])

    // 3. Mismatched completed asset fails closed before any write.
    for (const badName of [x86Archive, cliArchive]) {
      draft = true
      requests = []
      remoteAssets = [
        { id: 30, name: inventory, state: "starter", size: 0 },
        { id: 31, name: badName, state: "uploaded", size: 9, digest: "sha256:wrong" },
      ]
      const mismatch = await runAttach()
      expect(mismatch.exitCode).toBe(1)
      expect(mismatch.stdout).toContain("differs from the tagged build")
      expect(requests).toEqual([])
    }

    // 4. Release commit mismatch fails closed before any write.
    draft = true
    requests = []
    targetCommitish = "b".repeat(40)
    remoteAssets = []
    const wrongCommit = await runAttach()
    expect(wrongCommit.exitCode).toBe(1)
    expect(requests).toEqual([])
    targetCommitish = commit

    // 5. Failed or malformed asset listing aborts before any upload, delete, or publish.
    for (const mode of [LIST_ASSETS_MODE.http503, LIST_ASSETS_MODE.nonArray]) {
      draft = true
      requests = []
      listAssetsMode = mode
      remoteAssets = [
        { id: 40, name: cliArchive, state: "uploaded", size: 9, digest: "sha256:wrong" },
      ]
      const failedListing = await runAttach()
      expect(failedListing.exitCode, mode).toBe(1)
      expect(requests, mode).toEqual([])
      expect(draft, mode).toBe(true)
    }
    listAssetsMode = LIST_ASSETS_MODE.ok

    // 6. Swapped checksum file fails closed before any write.
    const armChecksumPath = join(assetsDir, `${armArchive}.sha256`)
    const originalArmChecksum = readFileSync(armChecksumPath, "utf8")
    writeFileSync(armChecksumPath, readFileSync(join(assetsDir, `${x86Archive}.sha256`), "utf8"))
    draft = true
    requests = []
    remoteAssets = []
    const swappedChecksum = await runAttach()
    writeFileSync(armChecksumPath, originalArmChecksum)
    expect(swappedChecksum.exitCode).toBe(1)
    expect(swappedChecksum.stdout).toContain(`Checksum file ${armArchive}.sha256 does not match`)
    expect(requests).toEqual([])
    expect(draft).toBe(true)

    // 7. Unexpected 9th file fails closed before any write.
    const extraFile = join(assetsDir, "scratch.log")
    writeFileSync(extraFile, "unrelated output\n")
    draft = true
    requests = []
    remoteAssets = []
    const unexpectedFile = await runAttach()
    rmSync(extraFile, { force: true })
    expect(unexpectedFile.exitCode).toBe(1)
    expect(unexpectedFile.stdout).toContain("Expected 8 binary release assets, found 9")
    expect(requests).toEqual([])
    expect(draft).toBe(true)
  } finally {
    server.stop(true)
    rmSync(scratch, { recursive: true, force: true })
  }
})
