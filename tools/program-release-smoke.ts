/**
 * SHA-256-pinned live smoke test running real published `waffle-program-release/5` binaries
 * (`git`, `python` + stdlib + sockets, `rg`, `tar`, `jq`) directly on the local `@waffle-os/runtime`.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { createRuntime, type Runtime } from "../packages/waffle/index.ts"
import { ProcessExitKind } from "../packages/waffle/proc/types.ts"
import {
  installPrograms,
  type PackageProgram,
  type PreparedReceipt,
  type ProgramPackage,
} from "../packages/waffle/programs/index.ts"
import { readDeterministicTarGzEntries } from "./tar-gz.ts"

export const SMOKE_RELEASE = {
  schema: "waffle-program-release/5",
  tag: "programs-v0.0.43",
  assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/",
  catalogUrl: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/catalog.json",
  catalogSha256: "98a99acb33904b961f6118b28e7c704ec70e3de346a607b3f0e94e4e16cddbd0",
  hostInterface: 10,
  catalogMaxBytes: 16 * 1024 * 1024,
} as const

const SMOKE_TARGETS = [
  { family: "git-wasi", programId: "git" },
  { family: "python", programId: "python" },
  { family: "ripgrep", programId: "rg" },
  { family: "tar", programId: "tar" },
  { family: "jq", programId: "jq" },
] as const

const RUN_DEADLINE_MS = 60_000
const OUTPUT_LIMIT_BYTES = 1024 * 1024
const STDLIB_WRITE_CONCURRENCY = 16
const decoder = new TextDecoder()

export interface SmokeCatalogArtifact {
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
}

export interface SmokeCatalogProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly argv0?: string
  readonly wasm: string
  readonly prepared: PreparedReceipt
}

export interface SmokeCatalogFamily {
  readonly name: string
  readonly programs: readonly SmokeCatalogProgram[]
  readonly artifacts: readonly SmokeCatalogArtifact[]
  readonly payloads: readonly {
    readonly name: string
    readonly mountPath: string
    readonly filename: string
    readonly descriptor: {
      readonly compressedBytes: number
      readonly compressedSha256: string
      readonly payloadCount: number
    }
  }[]
}

export interface SmokeCatalog {
  readonly schema: string
  readonly tag: string
  readonly assetBase: string
  readonly runtime: { readonly waffleHostInterface: number }
  readonly families: readonly SmokeCatalogFamily[]
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  assert.ok(response.ok && response.body, `${label}: HTTP ${response.status}`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maxBytes) throw new Error(`${label}: exceeded ${maxBytes} bytes`)
      chunks.push(part.value)
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function fetchVerifiedArtifact(
  url: string,
  expectedBytes: number,
  expectedSha256: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { redirect: "error" })
  const bytes = await readBoundedResponse(response, expectedBytes, url)
  assert.equal(bytes.byteLength, expectedBytes, `${url}: byte length mismatch`)
  assert.equal(sha256Hex(bytes), expectedSha256, `${url}: SHA-256 mismatch`)
  return bytes
}

export async function fetchPinnedCatalog(
  options: {
    readonly url?: string
    readonly sha256?: string
    readonly fetchImpl?: typeof fetch
  } = {},
): Promise<SmokeCatalog> {
  const url = options.url ?? SMOKE_RELEASE.catalogUrl
  const expectedSha256 = options.sha256 ?? SMOKE_RELEASE.catalogSha256
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(url, { redirect: "error" })
  const bytes = await readBoundedResponse(response, SMOKE_RELEASE.catalogMaxBytes, url)
  assert.equal(sha256Hex(bytes), expectedSha256, `${url}: catalog SHA-256 mismatch`)
  const catalog = JSON.parse(decoder.decode(bytes)) as SmokeCatalog
  assert.equal(catalog.schema, SMOKE_RELEASE.schema, "Unexpected catalog schema")
  assert.equal(catalog.tag, SMOKE_RELEASE.tag, "Unexpected catalog tag")
  assert.equal(catalog.assetBase, SMOKE_RELEASE.assetBase, "Unexpected catalog assetBase")
  assert.equal(
    catalog.runtime.waffleHostInterface,
    SMOKE_RELEASE.hostInterface,
    "Unexpected catalog host interface",
  )
  return catalog
}

interface VerifiedProgramPayload {
  readonly family: SmokeCatalogFamily
  readonly program: SmokeCatalogProgram
  readonly wasmBytes: Uint8Array
}

export function findRequiredProgram(
  catalog: SmokeCatalog,
  familyName: string,
  programId: string,
): {
  readonly family: SmokeCatalogFamily
  readonly program: SmokeCatalogProgram
  readonly artifact: SmokeCatalogArtifact
} {
  const family = catalog.families.find((entry) => entry.name === familyName)
  assert.ok(family, `Catalog missing family ${familyName}`)
  const program = family.programs.find((entry) => entry.id === programId)
  assert.ok(program, `Catalog family ${familyName} missing program ${programId}`)
  const artifact = family.artifacts.find((entry) => entry.filename === program.wasm)
  assert.ok(artifact, `Catalog family ${familyName} missing artifact ${program.wasm}`)
  assert.equal(artifact.bytes, program.prepared.output.bytes, `${programId}: receipt byte mismatch`)
  assert.equal(
    artifact.sha256,
    program.prepared.output.sha256,
    `${programId}: receipt SHA-256 mismatch`,
  )
  return { family, program, artifact }
}

async function fetchSmokePayloads(
  catalog: SmokeCatalog,
  fetchImpl: typeof fetch,
): Promise<{
  readonly programs: readonly VerifiedProgramPayload[]
  readonly pythonStdlib: Uint8Array
  readonly pythonStdlibCount: number
}> {
  const programs = await Promise.all(
    SMOKE_TARGETS.map(async ({ family: familyName, programId }) => {
      const { family, program, artifact } = findRequiredProgram(catalog, familyName, programId)
      const wasmBytes = await fetchVerifiedArtifact(
        catalog.assetBase + artifact.filename,
        artifact.bytes,
        artifact.sha256,
        fetchImpl,
      )
      return { family, program, wasmBytes }
    }),
  )
  const pythonEntry = programs.find((entry) => entry.family.name === "python")
  assert.ok(pythonEntry, "Catalog missing Python")
  const payload = pythonEntry.family.payloads.find((entry) => entry.name === "stdlib")
  assert.ok(payload, "Catalog python family missing stdlib metadata")
  assert.equal(payload.mountPath, "/", "Unexpected python stdlib mount path")
  const { filename: stdlib, descriptor } = payload
  const stdlibArtifact = pythonEntry.family.artifacts.find((entry) => entry.filename === stdlib)
  assert.ok(stdlibArtifact, `Catalog missing python stdlib artifact ${stdlib}`)
  assert.equal(stdlibArtifact.bytes, descriptor.compressedBytes, "python stdlib byte mismatch")
  assert.equal(stdlibArtifact.sha256, descriptor.compressedSha256, "python stdlib sha256 mismatch")
  const pythonStdlib = await fetchVerifiedArtifact(
    catalog.assetBase + stdlib,
    stdlibArtifact.bytes,
    stdlibArtifact.sha256,
    fetchImpl,
  )
  return { programs, pythonStdlib, pythonStdlibCount: descriptor.payloadCount }
}

async function writePythonStdlib(
  runtime: Runtime,
  archiveBytes: Uint8Array,
  expectedCount: number,
): Promise<void> {
  const parsed = readDeterministicTarGzEntries(archiveBytes, "python-stdlib.tgz", false)
  assert.equal(parsed.symlinks.size, 0, "python-stdlib.tgz must not contain symlinks")
  assert.equal(parsed.files.size, expectedCount, "python-stdlib.tgz payload file count mismatch")
  const directories = new Set<string>()
  for (const relPath of parsed.files.keys()) {
    const slash = relPath.lastIndexOf("/")
    if (slash > 0) directories.add("/" + relPath.slice(0, slash))
  }
  for (const directory of Array.from(directories).toSorted()) {
    await runtime.filesystem.mkdirp(directory)
  }
  const entries = Array.from(parsed.files.entries())
  for (let start = 0; start < entries.length; start += STDLIB_WRITE_CONCURRENCY) {
    const batch = entries.slice(start, start + STDLIB_WRITE_CONCURRENCY)
    await Promise.all(
      batch.map(([relPath, bytes]) => runtime.filesystem.writeFile("/" + relPath, bytes)),
    )
  }
}

async function runChecked(
  runtime: Runtime,
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<string> {
  const run = await runtime.run(command, Array.from(args), {
    cwd: options.cwd,
    env: options.env,
    stdout: { limitBytes: OUTPUT_LIMIT_BYTES },
    stderr: { limitBytes: OUTPUT_LIMIT_BYTES },
    deadlineMs: RUN_DEADLINE_MS,
  })
  const stdout = decoder.decode(run.stdout.bytes)
  const stderr = decoder.decode(run.stderr.bytes)
  const detail = `${command} ${args.join(" ")} failed (${JSON.stringify(run.exit)}): ${stderr}`
  assert.equal(run.exit?.kind, ProcessExitKind.EXITED, detail)
  assert.equal(run.exit.code, 0, detail)
  return stdout
}

async function verifyGitSmoke(runtime: Runtime): Promise<void> {
  const repo = "/work/git-smoke"
  await runtime.filesystem.mkdirp(repo)
  await runtime.filesystem.writeFile(`${repo}/hello.txt`, "hello waffle\n")
  const env = { HOME: "/work", GIT_CONFIG_NOSYSTEM: "1" }
  await runChecked(runtime, "/usr/bin/git", ["init"], { cwd: repo, env })
  await runChecked(runtime, "/usr/bin/git", ["config", "user.name", "Waffle Smoke"], {
    cwd: repo,
    env,
  })
  await runChecked(runtime, "/usr/bin/git", ["config", "user.email", "smoke@waffleos.dev"], {
    cwd: repo,
    env,
  })
  await runChecked(runtime, "/usr/bin/git", ["add", "hello.txt"], { cwd: repo, env })
  await runChecked(runtime, "/usr/bin/git", ["commit", "-m", "initial smoke commit"], {
    cwd: repo,
    env,
  })
  const subject = await runChecked(runtime, "/usr/bin/git", ["log", "-n", "1", "--pretty=%s"], {
    cwd: repo,
    env,
  })
  assert.equal(subject.trim(), "initial smoke commit")
}

const PYTHON_SOCKET_SCRIPT = String.raw`import http.client, json, os, socket, sysconfig

assert sysconfig.get_config_var("HAVE_READLINK")

def udp_loopback(family, host):
    with socket.socket(family, socket.SOCK_DGRAM) as a, socket.socket(family, socket.SOCK_DGRAM) as b:
        a.bind((host, 0))
        b.bind((host, 0))
        b.sendto(b"ping", a.getsockname())
        data, source = a.recvfrom(64)
        a.sendto(data.upper(), source)
        reply, replier = b.recvfrom(64)
        assert reply == b"PING" and source == b.getsockname() and replier == a.getsockname()

udp_loopback(socket.AF_INET, "127.0.0.1")
udp_loopback(socket.AF_INET6, "::1")

with socket.create_server(("127.0.0.1", 0)) as server:
    client = http.client.HTTPConnection("localhost", server.getsockname()[1], timeout=30)
    client.request("GET", "/smoke")
    conn, _ = server.accept()
    with conn:
        req = b""
        while not req.endswith(b"\r\n\r\n"):
            req += conn.recv(1024)
        body = b"ok-from-waffle-socket"
        conn.sendall(b"HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body))
    resp = client.getresponse()
    payload = resp.read().decode()
    client.close()

print(json.dumps({"os": os.name, "status": resp.status, "payload": payload}))
`

async function verifyPythonSmoke(runtime: Runtime): Promise<void> {
  await runtime.network()
  await runtime.filesystem.mkdirp("/work/py")
  await runtime.filesystem.writeFile("/work/py/smoke.py", PYTHON_SOCKET_SCRIPT)
  const out = await runChecked(runtime, "/usr/bin/python", ["/work/py/smoke.py"], {
    cwd: "/work/py",
    env: { PYTHONDONTWRITEBYTECODE: "1", LC_ALL: "C.UTF-8" },
  })
  assert.deepEqual(JSON.parse(out), {
    os: "posix",
    status: 200,
    payload: "ok-from-waffle-socket",
  })
}

async function verifyRgTarJqSmoke(runtime: Runtime): Promise<void> {
  await runtime.filesystem.mkdirp("/work/search")
  await runtime.filesystem.writeFile("/work/search/match.txt", "alpha\nwaffle-needle-42\nomega\n")
  const rgOut = await runChecked(
    runtime,
    "/usr/bin/rg",
    ["--no-heading", "--no-line-number", "waffle-needle", "/work/search/match.txt"],
    { cwd: "/work" },
  )
  assert.equal(rgOut.trim(), "waffle-needle-42")

  await runtime.filesystem.mkdirp("/work/tar-src")
  await runtime.filesystem.mkdirp("/work/tar-dst")
  await runtime.filesystem.writeFile("/work/tar-src/note.txt", "tar roundtrip ok\n")
  await runChecked(runtime, "/usr/bin/tar", ["-cf", "/work/bundle.tar", "-C", "/work/tar-src", "."])
  await runChecked(runtime, "/usr/bin/tar", ["-xf", "/work/bundle.tar", "-C", "/work/tar-dst"])
  assert.equal(await runtime.filesystem.readText("/work/tar-dst/note.txt"), "tar roundtrip ok\n")

  await runtime.filesystem.writeFile("/work/data.json", JSON.stringify({ items: [1, 2, 3] }))
  const jqOut = await runChecked(
    runtime,
    "/usr/bin/jq",
    ["-r", ".items | map(. * 2) | add", "/work/data.json"],
    { cwd: "/work" },
  )
  assert.equal(jqOut.trim(), "12")
}

export async function runProgramReleaseSmoke(fetchImpl: typeof fetch = fetch): Promise<void> {
  const catalog = await fetchPinnedCatalog({ fetchImpl })
  const { programs, pythonStdlib, pythonStdlibCount } = await fetchSmokePayloads(catalog, fetchImpl)
  const runtimeRoot = new URL("../packages/waffle/", import.meta.url)
  const runtime = createRuntime({
    workers: {
      fs: new URL("browser/fs-worker.ts", runtimeRoot),
      notification: new URL("browser/notification-worker.ts", runtimeRoot),
      processOwner: new URL("browser/process-owner-worker.ts", runtimeRoot),
    },
    filesystem: { storage: "memory" },
  })
  try {
    const packages: ProgramPackage[] = programs.map(({ family, program, wasmBytes }) => {
      const descriptor: PackageProgram = {
        path: program.path,
        aliases: Array.from(program.aliases),
        ...(program.argv0 === undefined ? {} : { argv0: program.argv0 }),
        source: async () => wasmBytes,
        prepared: program.prepared,
      }
      return { name: family.name, programs: [descriptor] }
    })
    await installPrograms(runtime, packages)
    await writePythonStdlib(runtime, pythonStdlib, pythonStdlibCount)
    await verifyGitSmoke(runtime)
    await verifyPythonSmoke(runtime)
    await verifyRgTarJqSmoke(runtime)
  } finally {
    await runtime.dispose()
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await runProgramReleaseSmoke()
  console.log(
    `Verified live ${SMOKE_RELEASE.tag} programs (git, python+stdlib+sockets, rg, tar, jq) on local runtime.`,
  )
}
