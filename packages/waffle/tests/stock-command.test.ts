import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { spawnSync } from "node:child_process"
import wabt from "wabt"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.ts"
import {
  CANNOT_EXECUTE,
  runWasiCommand,
  StockHostUnavailableError,
} from "../../../tools/program-wasi-command.ts"
import { loadStockLocks } from "../../../tools/program-wasi-locks.ts"
import { guestPathOf } from "../../../tools/program-wasi-kernel.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.js"

/** The most host commands one test here runs one after another. */
const MAX_SEQUENTIAL_COMMANDS = 3
setDefaultTimeout(testCap(MAX_SEQUENTIAL_COMMANDS))

const runner = resolve(import.meta.dir, "../../../tools/program-wasi-command.ts")
const compiler = await wabt()
const route = '(import "runtime_fs" "cwd_route" (func $route (result i32)))'
const command = '(memory (export "memory") 1) (func (export "_start"))'

function compile(wat: string) {
  const module = compiler.parseWat("stock-command.wat", "(module " + wat + ")", {
    exceptions: true,
    threads: true,
  })
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

function invoke(wat: string, options: string[] = [], host = "node") {
  const directory = mkdtempSync(
    resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "waffle-stock-"),
  )
  try {
    const path = resolve(directory, "guest.wasm")
    writeFileSync(path, compile(wat))
    return spawnSync(host, [runner].concat(options, "--", path), {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test("both byte admission passes require one exact route function and refuse legacy imports", () => {
  for (const rewritten of [false, true]) {
    const inspect = (imports: string) =>
      inspectDefaultLauncherAbi(compile(imports + command), { rewritten }).valid
    expect(inspect(route)).toBe(true)
    for (const bad of [
      '(import "runtime_fs" "cwd_route" (global i32))',
      '(import "runtime_fs" "cwd_route" (func (param i32) (result i32)))',
      '(import "runtime_fs" "cwd_route" (func (result i64)))',
      route + route.replace("$route", "$duplicate"),
      '(import "runtime_proc" "cwd" (func (param i32 i32) (result i32)))',
    ])
      expect(inspect(bad)).toBe(false)
  }
})

test("imported memory routes the command to the kernel; the stock host still refuses it", async () => {
  const memory = '(import "env" "memory" (memory 1 2 shared))'
  const thread = '(import "wasi" "thread-spawn" (func (param i32) (result i32)))'
  const entries = '(func (export "_start")) (func (export "wasi_thread_start") (param i32 i32))'
  const locks = await loadStockLocks()
  for (const imports of [memory, thread + memory]) {
    // The kernel path takes the command, and needs a --dir host directory holding the program.
    const result = invoke(imports + entries)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("exactly one --dir host directory")
    expect(() =>
      runWasiCommand(compile(imports + entries), { args: [], env: {}, preopens: {}, locks }),
    ).toThrow("stock commands require private")
  }
})

// Bun's node:wasi ignores returnOnExit: start() returns nothing, and proc_exit ends the whole
// process, so the stock host would lose the exit status and every check made after the guest.
test("the stock host refuses Bun instead of skipping its post-exit checks", async () => {
  // The guest never reads the clock, so --require-clock-read must not report success.
  const cli = invoke(route + command, ["--require-clock-read"], "bun")
  expect(cli.status, cli.stderr).toBe(CANNOT_EXECUTE)
  expect(cli.stderr).toContain("StockHostUnavailableError")
  expect(cli.stderr).toContain("Node")
  const locks = await loadStockLocks()
  expect(() =>
    runWasiCommand(compile(route + command), { args: [], env: {}, preopens: {}, locks }),
  ).toThrow(StockHostUnavailableError)
})

test("a relative --dir name leaves the default working directory at /", () => {
  // Preview 1 names a preopen "." for paths relative to the guest cwd; it has no absolute place.
  const result = invoke(route + command, ["--dir", `.=${process.cwd()}`])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).not.toContain("Error")
})

test("host paths map through grants by whole path segments", () => {
  const root = mkdtempSync(resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "waffle-grant-"))
  try {
    const host = resolve(root, "tree")
    for (const name of ["..foo", "nested"]) mkdirSync(resolve(host, name), { recursive: true })
    const grants = [{ guest: "/work", host }]
    expect(guestPathOf(resolve(host, "..foo"), grants)).toBe("/work/..foo")
    expect(guestPathOf(host, grants)).toBe("/work")
    expect(guestPathOf(root, grants)).toBeUndefined()
    // The deepest covering grant wins.
    const nested = grants.concat({ guest: "/inner", host: resolve(host, "nested") })
    expect(guestPathOf(resolve(host, "nested"), nested)).toBe("/inner")
    expect(guestPathOf(host, [{ guest: ".", host }])).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("internal start work and the pure route are allowed", () => {
  const result = invoke(
    route +
      command +
      "(func $init (i32.store (i32.const 0) (i32.const 7)) (if (call $route) (then unreachable))) (start $init)",
  )
  expect(result.status, result.stderr).toBe(0)
  for (const cwd of ["", "relative"])
    expect(invoke(route + command, ["--cwd", cwd]).stderr).toContain("absolute")
})

const early = [
  ["runtime_fs", "getcwd", 3],
  ["runtime_proc", "process_id", 0],
  ["runtime_proc", "pipe2", 2],
  ["runtime_net", "socket", 4],
  ["wasi_snapshot_preview1", "random_get", 2],
  ["wasi_snapshot_preview1", "fd_close", 1],
  ["wasi_snapshot_preview1", "fd_renumber", 2],
  ["runtime_fs", "fd_flock", 2],
] as const
for (const [namespace, name, count] of early) {
  test("true start refuses " + namespace + "." + name + " before dispatch", () => {
    const binding =
      '(import "' +
      namespace +
      '" "' +
      name +
      '" (func $early ' +
      "(param i32) ".repeat(count) +
      "(result i32)))"
    const call = "(drop (call $early " + "(i32.const 0) ".repeat(count) + "))"
    const result = invoke(route + binding + command + "(func $init " + call + ") (start $init)")
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Wasm start section called " + namespace + "." + name)
  })
}
test("catching an early exception does not admit the command", () => {
  const result = invoke(
    route +
      '(import "runtime_proc" "process_id" (func $pid (result i32))) (memory (export "memory") 1) (func $init (try (do (drop (call $pid))) (catch_all))) (start $init) (func (export "_start") unreachable)',
  )
  expect(result.stderr).toContain("Wasm start section called runtime_proc.process_id")
  expect(result.stderr).not.toContain("RuntimeError: unreachable")
})
