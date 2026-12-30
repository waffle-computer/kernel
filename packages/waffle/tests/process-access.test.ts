import { expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.ts"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.ts"
import { wantedBy } from "../kernel/abi/wanted.ts"
import { compileCore, compileForLanes, modulesFrom } from "../kernel/core/load.ts"
import { buildOf, Core, coreNamed } from "./kernel/core/builds.ts"
import { coreFile } from "./kernel/core/files.ts"
import { checkImports } from "../kernel/worker/starting.ts"
import { I32 } from "../kernel/worker/wasm-code.ts"
import { build } from "./kernel/worker/module.ts"

function program(name: string, arity: number): Uint8Array<ArrayBuffer> {
  const params = Array.from({ length: arity }, () => I32)
  return build({
    imports: [{ module: "runtime_proc", name, params, results: [I32] }],
    functions: [{ export: "_start", code: [] }],
  })
}

const prepare = await loadWafflify()
const retired = {
  exec_access: 4,
  inherited_fd: 1,
  interrupted: 0,
  job_of: 1,
  kill_job: 2,
  wait_job: 3,
  pipe: 1,
  poll: 4,
}

for (const [name, arity] of Object.entries(retired)) {
  test(`source and prepared programs cannot import runtime_proc.${name}`, () => {
    const bytes = program(name, arity)
    const refused = new WebAssembly.CompileError(`unsupported import runtime_proc.${name}`)
    expect(checkImports(bytes)).toEqual(refused)
    const module = new WebAssembly.Module(bytes)
    expect(inspectDefaultLauncherAbi(bytes, { rewritten: false })).toMatchObject({
      valid: false,
      reason: `unsupported import runtime_proc.${name}`,
    })
    expect(() => rewriteInterrupts(bytes)).toThrow(`unsupported runtime_proc import ${name}`)
    expect(() => prepare(bytes, InterruptProfile.Ordinary)).toThrow(name)
    expect(() => wantedBy(module)).toThrow(`runtime_proc.${name}`)
  })
}

test("the same program can use the child and descriptor calls", () => {
  const current = { spawn: 2, waitid: 4, pipe2: 2, ppoll: 5, claim_signal: 1 }
  for (const [name, arity] of Object.entries(current)) {
    const bytes = program(name, arity)
    expect(checkImports(bytes)).toBe(0)
    expect(inspectDefaultLauncherAbi(bytes, { rewritten: false }).valid).toBe(true)
    expect(() => rewriteInterrupts(bytes)).not.toThrow()
    expect(() => prepare(bytes, InterruptProfile.Ordinary)).not.toThrow()
    expect(wantedBy(new WebAssembly.Module(bytes))).toEqual([{ module: "runtime_proc", name }])
  }
})

test("old access requests are refused", () => {
  const obsolete = { access_start: 5, access_take: 1, access_cancel: 1, exec_access: 5 }
  for (const [name, arity] of Object.entries(obsolete)) {
    const bytes = program(name, arity)
    expect(inspectDefaultLauncherAbi(bytes, { rewritten: false }).valid).toBe(false)
    expect(() => rewriteInterrupts(bytes)).toThrow(WebAssembly.CompileError)
  }
})

test("the bridges for private memory, shared memory and lanes expose only current process calls", async () => {
  const core = coreNamed(process.env.LAB_CORE)
  const modules = modulesFrom(
    core === Core.TYPESCRIPT
      ? (file) => Bun.file(new URL(`../kernel/core/${file}`, import.meta.url)).bytes()
      : buildOf(core, coreFile),
  )
  const { bridge, sharedBridge } = await compileCore(modules)
  const lanes = await compileForLanes(modules)
  const refused = Object.keys(retired).map((name) => `runtime_proc.${name}`)
  for (const module of [bridge, sharedBridge, lanes]) {
    const names = WebAssembly.Module.exports(module).map(({ name }) => name)
    expect(names).toContain("runtime_proc.pipe2")
    expect(names.filter((name) => refused.includes(name))).toEqual([])
  }
})

test("the prefix check accepts an adapter's own poll and detects a truncated import", () => {
  const bytes = build({
    shared: true,
    most: 5,
    imports: [{ module: "adapter", name: "poll", params: [], results: [] }],
    functions: [{ export: "_start", code: [] }],
  })
  const offset = Buffer.from(bytes).indexOf("poll")
  expect(offset).toBeGreaterThan(0)
  const head = bytes.subarray(0, offset)
  expect(checkImports(head)).toEqual(
    new WebAssembly.CompileError("Truncated declaration section"),
  )
  const need = checkImports(head, bytes.length) as number
  expect(need).toBeGreaterThan(offset)
  expect(need).toBeLessThan(bytes.length)
  expect(checkImports(bytes.subarray(0, need), bytes.length)).toBe(0)
})
