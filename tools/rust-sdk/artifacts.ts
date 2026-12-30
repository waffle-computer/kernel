import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { PAGE_BYTES } from "../../packages/waffle/memory/wasm-pages.ts"
import { verifyPrivateStack } from "../program-fork-wasm.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../shared-memory-limits.ts"
import { VerificationMode, verifyWasiGuest } from "../program-build-tools.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { cargo, type Project } from "./cargo.ts"

const buildScriptTrace = /^\[\S+ \d+\.\d+\.\d+(?:[-+][\w.+-]+)?\] /
const event = {
  artifact: "compiler-artifact",
  diagnostic: "compiler-message",
  script: "build-script-executed",
  finished: "build-finished",
} as const
interface Artifact {
  reason: typeof event.artifact
  executable?: string | null
  filenames: string[]
  target: { name: string; kind: string[] }
  manifest_path: string
}
interface Script {
  reason: typeof event.script
  package_id: string
  linked_libs: string[]
  out_dir: string
}
type Message =
  | Artifact
  | Script
  | { reason: typeof event.diagnostic }
  | { reason: typeof event.finished; success: boolean }

const runtimes = new Set([
  "c++",
  "c++abi",
  "stdc++",
  "supc++",
  "unwind",
  "wasi-emulated-process-clocks",
])

function runtimeRequest(directive: string) {
  // rustc accepts [kind[:modifiers]=]name[:rename], including verbatim archive names.
  const names = directive.slice(directive.indexOf("=") + 1).split(":")
  return names.some((name) => runtimes.has(basename(name).replace(/^lib(.+)\.a$/, "$1")))
}

// Pinned Cargo uses <profile>/build/<package>/<unit>/out for both compilation and
// execution. The script executable always belongs to the host, even for a guest run.
function packageDirectory(out: string) {
  return resolve(out, "../..")
}

function checkScripts(scripts: readonly Script[], hostBuilds: ReadonlySet<string>) {
  for (const script of scripts) {
    if (hostBuilds.has(packageDirectory(script.out_dir))) continue
    const request = script.linked_libs.find(runtimeRequest)
    if (request)
      throw new Error(
        `${script.package_id} requests rustc-link-lib=${request}. Waffle selects the guest runtime.`,
      )
  }
}

function verify(path: string, project: Project, requiredImports?: readonly string[]) {
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  assert.ok(
    WebAssembly.Module.customSections(module, "name").length,
    `Missing Wasm name section: ${path}`,
  )
  const { target, privateMemory } = project.options
  if (privateMemory) verifyPrivateStack(path, bytes, module, privateMemory.stackBytes)
  const write = process.stdout.write
  try {
    process.stdout.write = process.stderr.write.bind(process.stderr)
    verifyWasiGuest(path, {
      target,
      profile: VerificationMode.Shared,
      privateMaximumPages: privateMemory ? privateMemory.maxBytes / PAGE_BYTES : undefined,
      threadMaximumPages: target === WASI_THREADS_TARGET ? THREAD_DEFAULT_MEMORY_PAGES : undefined,
      requiredImports,
    })
  } finally {
    process.stdout.write = write
  }
}

interface Verification {
  collect: (message: Message) => void
  check: () => void
}

/** Build and Clippy both emit Cargo JSON interleaved with verbose script traces. */
export async function compilerEvents(
  project: Project,
  args: string[],
  program: string,
  verification?: Verification,
) {
  const { json } = project.options.diagnostics
  const report = project.diagnostics ?? process.stderr.write.bind(process.stderr)
  const decoder = new TextDecoder()
  let partial = ""
  let success = ""
  function consume(line: string) {
    assert.ok(!success, "Unexpected event after Cargo success")
    if (buildScriptTrace.test(line)) {
      report(line + "\n")
      return
    }
    const message: Message = JSON.parse(line)
    if (message.reason === event.finished && message.success) {
      success = line
      return
    }
    if (json) process.stdout.write(line + "\n")
    verification?.collect(message)
  }
  function onStdout(chunk: Uint8Array) {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n")
    partial = lines.pop()!
    for (const line of lines) consume(line)
  }
  await cargo(project, args, { program, onStdout })
  assert.ok(success && !partial && !decoder.decode(), "Incomplete Cargo events")
  verification?.check()
  if (json) process.stdout.write(success + "\n")
}

export async function compile(
  project: Project,
  args: string[],
  requiredImports?: readonly string[],
) {
  const paths = new Set<string>()
  const scripts: Script[] = []
  const hostBuilds = new Set<string>()
  function collect(message: Message) {
    if (message.reason === event.script && message.linked_libs.length) scripts.push(message)
    if (message.reason !== event.artifact) return
    if (message.target.kind.includes("custom-build"))
      hostBuilds.add(packageDirectory(dirname(message.filenames[0])))
    if (message.target.name === "libc" && message.target.kind.includes("lib")) {
      assert.equal(
        message.manifest_path,
        join(project.sdk.libc, "Cargo.toml"),
        "Unexpected libc artifact",
      )
    }
    const path = message.executable
    if (!path?.endsWith(".wasm")) return
    assert.ok(!paths.has(path), `Multiple commands share ${path}`)
    paths.add(path)
  }
  function check() {
    checkScripts(scripts, hostBuilds)
    for (const path of paths) verify(path, project, requiredImports)
  }
  await compilerEvents(project, args, project.sdk.cargo, { collect, check })
  return Array.from(paths)
}
