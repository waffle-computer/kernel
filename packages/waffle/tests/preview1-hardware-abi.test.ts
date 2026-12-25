import { expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

const operations = [
  ["runtime_audio", "open", "i32 i32"],
  ["runtime_audio", "write", "i32 i32 i32"],
  ["runtime_audio", "read", "i32 i32 i32"],
  ["runtime_audio", "wait", "i32 i32 i64 i32"],
  ["runtime_audio", "status", "i32 i32"],
  ["runtime_audio", "control", "i32 i32 i32"],
  ["runtime_audio", "close", "i32"],
  ["runtime_media", "open", "i32 i32"],
  ["runtime_media", "append", "i32 i32 i32"],
  ["runtime_media", "completions", "i32 i32 i32 i64 i32"],
  ["runtime_media", "arena_write", "i32 i32 i32 i32"],
  ["runtime_media", "arena_read", "i32 i32 i32 i32"],
  ["runtime_media", "close", "i32"],
] as const

function operation(module: string, name: string, params: string, result = "i32") {
  return `(import "${module}" "${name}" (func (param ${params}) (result ${result})))`
}

function binary(imports: string, memory = '(memory (export "memory") 1)') {
  return compileWat("hardware.wat", `(module ${imports} ${memory} (func (export "_start")))`)
}

test("the hardware imports pass private and threaded admission before and after rewriting", async () => {
  const imports = operations.map(([mod, name, params]) => operation(mod, name, params)).join("\n")
  const threaded = `
    (import "wasi" "thread-spawn" (func (param i32) (result i32)))
    (import "env" "memory" (memory 1 2 shared))
    (func (export "wasi_thread_start") (param i32 i32))`
  for (const [bytes, profile] of [
    [await binary(imports), InterruptProfile.Ordinary],
    [await binary(imports, threaded), InterruptProfile.Supervised],
  ] as const) {
    expect(inspectDefaultLauncherAbi(bytes, { rewritten: false })).toEqual({ valid: true })
    const rewritten = rewriteInterrupts(bytes, {
      profile,
      interval: 1,
    })
    expect(inspectDefaultLauncherAbi(rewritten, { rewritten: true })).toEqual({ valid: true })
  }
})

test("a program imports a memory that nobody shares only from a host that makes one", async () => {
  const importing = (name: string, limits: string): Promise<Uint8Array> =>
    binary(`(import "env" "${name}" (memory ${limits}))`, '(export "memory" (memory 0))')
  for (const limits of ["1", "1 2"]) {
    const bytes = await importing("memory", limits)
    const command = { rewritten: true, privateCommand: true }
    expect(inspectDefaultLauncherAbi(bytes, { ...command, hostMemory: true })).toEqual({
      valid: true,
    })
    for (const options of [command, { rewritten: true }])
      expect(inspectDefaultLauncherAbi(bytes, options)).toEqual({
        valid: false,
        reason: "imported env.memory must be shared with a maximum",
      })
  }
  for (const [name, limits] of [
    ["memory", "1 2 shared"],
    ["other", "1"],
  ] as const) {
    const options = { rewritten: true, privateCommand: true, hostMemory: true }
    expect(inspectDefaultLauncherAbi(await importing(name, limits), options).valid).toBe(false)
  }
})

test.each(operations)(
  "both admission passes reject wrong types for %s.%s",
  async (mod, name, params) => {
    const badParams = params.includes("i64")
      ? params.replace("i64", "i32")
      : params.replace("i32", "i64")
    const wrongArgument = await binary(operation(mod, name, badParams))
    const wrongResult = await binary(operation(mod, name, params, "i64"))
    const failure = { valid: false, reason: `invalid import signature for ${mod}.${name}` }
    for (const rewritten of [true, false]) {
      expect(inspectDefaultLauncherAbi(wrongArgument, { rewritten })).toEqual(failure)
      expect(inspectDefaultLauncherAbi(wrongResult, { rewritten })).toEqual(failure)
    }
  },
)

test.each(["runtime_audio", "runtime_media"])(
  "%s needs the kernel and accepts only known functions",
  async (mod) => {
    const bytes = await binary(operation(mod, "open", "i32 i32"))
    const unknown = await binary(operation(mod, "unknown", "i32"))
    const global = await binary(`(import "${mod}" "open" (global i32))`)
    for (const rewritten of [false, true]) {
      expect(inspectDefaultLauncherAbi(bytes, { rewritten, privateCommand: true })).toEqual({
        valid: false,
        reason: "Audio and media require the kernel launcher",
      })
      expect(inspectDefaultLauncherAbi(unknown, { rewritten }).valid).toBe(false)
      expect(inspectDefaultLauncherAbi(global, { rewritten }).valid).toBe(false)
    }
  },
)
