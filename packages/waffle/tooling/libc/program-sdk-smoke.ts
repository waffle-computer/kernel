import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import wabt from "wabt"
import { releaseDownload, saveReleaseResponse } from "../../../../tools/ci-release-download.ts"
import {
  programBytesIdentity,
  programOptimizer,
  readWasiLibcPin,
  wasiTarget,
  WASI_THREADS_TARGET,
} from "../../../../tools/program-build-tools.ts"
import { runOwned } from "../../scripts/owned-command.ts"

const runtime = resolve(import.meta.dir, "../..")
const fixture = "program-sdk-consumer.ts"
const interrupt = new AbortController()
const signal = interrupt.signal
const stop = () => interrupt.abort()
const { values, positionals } = parseArgs({
  options: { "with-c-build": { type: "boolean" } },
  allowPositionals: true,
})
const withC = values["with-c-build"]
const executable = process.env.WAFFLIFY_EXECUTABLE
assert.ok(
  executable && positionals.length <= 1,
  "Usage: WAFFLIFY_EXECUTABLE=... bun program-sdk-smoke.ts [--with-c-build] [runtime.tgz]",
)

function assertIsolated(directory: string) {
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    assert.ok(
      !existsSync(join(parent, ".git")) && !existsSync(join(parent, "node_modules")),
      `Set TMPDIR outside checkouts and dependency trees (found one at ${parent})`,
    )
    if (parent === dirname(parent)) return
  }
}

async function install(scratch: string, cwd: string) {
  const archive = join(scratch, "runtime.tgz")
  if (positionals[0]) copyFileSync(positionals[0], archive)
  else
    await runOwned(
      [process.execPath, "pm", "pack", "--ignore-scripts", "--quiet", "--filename", archive],
      { cwd: runtime, signal },
    )
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@waffle-os/runtime": `file:${archive}` },
    }),
  )
  await runOwned(
    [process.execPath, "install", "--ignore-scripts", "--linker=hoisted", "--backend=copyfile"],
    {
      cwd,
      signal,
      env: { HOME: scratch, TMPDIR: scratch },
    },
  )
  copyFileSync(join(import.meta.dir, "../fixtures", fixture), join(cwd, fixture))
}

async function download(url: string, expectedSha256: string, destination: string) {
  const response = await releaseDownload(url, {
    expectedSha256,
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
  })
  assert.ok(response.ok, `HTTP ${response.status} downloading ${url}`)
  await saveReleaseResponse(destination, response)
}

async function optimizer(scratch: string, destination: string) {
  const { archive, archiveSha256, linuxX64Sha256 } = programOptimizer
  let source = process.env.WASM_OPT
  if (!source) {
    const directory = archive.replace(/-x86_64-linux\.tar\.gz$/, "")
    const tag = directory.slice("binaryen-".length)
    const path = join(scratch, archive)
    await download(
      `https://github.com/WebAssembly/binaryen/releases/download/${tag}/${archive}`,
      archiveSha256,
      path,
    )
    const member = `${directory}/bin/wasm-opt`
    await runOwned(["tar", "-xzf", path, member], { cwd: scratch, signal })
    source = join(scratch, member)
  }
  copyFileSync(source, destination)
  assert.equal(programBytesIdentity(readFileSync(destination)).sha256, linuxX64Sha256)
}

async function commands(cwd: string) {
  const compiler = await wabt()
  const inputs = {
    hello: String.raw`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1 4096)
      (data (i32.const 0) "\10\00\00\00\06\00\00\00")
      (data (i32.const 16) "hello\0a")
      (func $_start (export "_start")
        (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`,
    supervised: `(module (import "env" "memory" (memory 1 2 shared))
      (export "memory" (memory 0)) (func (export "_start")))`,
  }
  for (const [name, wat] of Object.entries(inputs)) {
    const module = compiler.parseWat(name, wat, { threads: true })
    try {
      writeFileSync(join(cwd, name + ".wasm"), module.toBinary({ write_debug_names: true }).buffer)
    } finally {
      module.destroy()
    }
  }
}

async function cBuild(cwd: string, bin: string) {
  const sdk = process.env.WASI_SDK_PATH
  assert.ok(sdk, "--with-c-build requires WASI_SDK_PATH")
  const { sysroots } = readWasiLibcPin(join(cwd, "node_modules/@waffle-os/runtime"))
  for (const target of [wasiTarget, WASI_THREADS_TARGET]) {
    const { url, sha256, asset } = sysroots[target]
    await download(url, sha256, join(cwd, asset))
  }
  for (const tool of [
    "bash",
    "flock",
    "dirname",
    "basename",
    "realpath",
    "mkdir",
    "mktemp",
    "python3",
    "setsid",
    "timeout",
    "sleep",
    "rm",
  ]) {
    const path = Bun.which(tool)
    assert.ok(path, `Missing ${tool}`)
    symlinkSync(path, join(bin, tool))
  }
  return { WASI_SDK_PATH: realpathSync(sdk) }
}

async function smoke(scratch: string, cli: string) {
  assertIsolated(scratch)
  const cwd = join(scratch, "consumer")
  const bin = join(cwd, "bin")
  mkdirSync(bin, { recursive: true })
  await install(scratch, cwd)
  assert.ok(lstatSync(cli).isFile())
  const pin = programBytesIdentity(readFileSync(cli)).sha256
  copyFileSync(cli, join(bin, "wafflify"))
  await optimizer(scratch, join(bin, "wasm-opt"))
  await commands(cwd)
  const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim()
  symlinkSync(node, join(bin, "node"))
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: bin,
    WAFFLIFY_SHA256: pin,
    SDK_COMMIT: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: runtime,
      encoding: "utf8",
    }).trim(),
    ...(withC ? await cBuild(cwd, bin) : {}),
  }
  await runOwned([node, fixture], { cwd, env, signal })
  await runOwned([process.execPath, "--no-install", fixture], { cwd, env, signal })
}

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "waffle-sdk-"))
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
try {
  await smoke(scratch, executable)
} finally {
  process.off("SIGINT", stop)
  process.off("SIGTERM", stop)
  rmSync(scratch, { recursive: true, force: true })
}
