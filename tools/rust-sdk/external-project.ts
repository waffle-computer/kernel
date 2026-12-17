import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parseModuleMemory } from "../../packages/waffle/memory/declarations.ts"
import { startOwned, type OwnedResult } from "../../packages/waffle/scripts/owned-command.ts"
import { COMMAND_CAP_MS } from "./caps.ts"
import { withCommand } from "./command.ts"
import { logTail } from "./log-tail.ts"

export const privateTarget = "wasm32-unknown-waffle"
export const threadsTarget = "wasm32-unknown-waffle-threads"
export interface Project {
  cwd: string
  env: NodeJS.ProcessEnv
  /** The deadline the test's commands share. */
  signal: AbortSignal
}
export const json = "--message-format=json"

export async function file(directory: string, name: string, text: string) {
  const path = join(directory, name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

export async function project(
  directory: string,
  name: string,
  manifest = "",
  source = "fn main() {}",
) {
  await file(
    directory,
    "Cargo.toml",
    `[package]
name = "${name}"
version = "0.1.0"
edition = "2024"
${manifest}
`,
  )
  await file(directory, "src/main.rs", source)
}

export async function run(input: Project, args: string[], failure?: RegExp) {
  const result = await startOwned(args, { ...input, output: "pipe", timeoutMs: COMMAND_CAP_MS })
    .result
  // A stopped command's captured output is the only record of where it hung.
  const shown = `${args.join(" ")}\n${logTail(result.stdout)}\n${logTail(result.stderr)}`
  assert.equal(result.stopped, false, shown)
  if (failure) {
    assert.notEqual(result.exitCode, 0, shown)
    assert.ok(failure.test(result.stderr), `${failure} is not in the errors of ${shown}`)
    assert.ok(!result.stdout.includes('"success":true'), `success reported by ${shown}`)
    return result
  }
  assert.equal(result.exitCode, 0, shown)
  return result
}

export function invoke(input: Project, args: string[], failure?: RegExp) {
  return run(input, ["cargo-waffle", "build"].concat(args), failure)
}

export function commands(result: OwnedResult): { executable: string; fresh: boolean }[] {
  const events = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.deepEqual(events.at(-1), { reason: "build-finished", success: true })
  return events.filter(
    (event) => event.reason === "compiler-artifact" && event.executable?.endsWith(".wasm"),
  )
}

export async function execute(path: string, stdout: string, threads = false) {
  const bytes = new Uint8Array(await readFile(path))
  const [memory] = parseModuleMemory(bytes)
  assert.equal(memory.maximumPages, threads ? 512 : 4096)
  assert.equal(memory.origin, threads ? "imported" : "defined")
  assert.equal(memory.kind, threads ? "shared" : "private")
  const program = "/bin/external"
  await withCommand(program, bytes, async (runtime) => {
    const result = await runtime.run(program, [], { cwd: "/work", deadlineMs: 60_000 })
    assert.equal(new TextDecoder().decode(result.stderr.bytes), "")
    assert.equal(result.exit?.code, 0)
    assert.equal(new TextDecoder().decode(result.stdout.bytes), stdout)
  })
}
