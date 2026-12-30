import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PAGE_BYTES } from "../../packages/waffle/memory/wasm-pages.ts"
import { verifyPrivateStack } from "../program-fork-wasm.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../shared-memory-limits.ts"
import { VerificationMode, verifyWasiGuest } from "../program-build-tools.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { cargo, type Project } from "./cargo.ts"

const event = { artifact: "compiler-artifact", finished: "build-finished" } as const
const buildScriptTrace = /^\[\S+ \d+\.\d+\.\d+(?:[-+][\w.+-]+)?\] /
interface Message {
  reason: string
  executable?: string | null
  success?: boolean
  target: { name: string; kind: string[] }
  manifest_path: string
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

export async function compile(
  project: Project,
  args: string[],
  requiredImports?: readonly string[],
) {
  const { json } = project.options.diagnostics
  const report = project.diagnostics ?? process.stderr.write.bind(process.stderr)
  const paths = new Set<string>()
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
    if (message.reason !== event.artifact) return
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
  function onStdout(chunk: Uint8Array) {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n")
    partial = lines.pop()!
    for (const line of lines) consume(line)
  }
  await cargo(project, args, { onStdout })
  assert.ok(success && !partial && !decoder.decode(), "Incomplete Cargo events")
  for (const path of paths) verify(path, project, requiredImports)
  if (json) process.stdout.write(success + "\n")
  return Array.from(paths)
}
