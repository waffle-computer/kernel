import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  resolveWasiSdk,
  readWasiLibcPin,
  type WasiTarget,
} from "../../../tools/wasi-libc-install.ts"
import { Wasi } from "../core/wasi.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { ProcessABI } from "../proc/abi.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { createWiredSupervisor } from "./support/owned-supervisor.js"
import { TestVfs } from "./vfs-test-fs.js"
import { runLibcGuestFixture } from "./libc-guest-runner.js"
import { developmentSysroot, pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import { startOwned } from "../scripts/owned-command.ts"

const scratch = process.env.WASI_LIBC_SCRATCH_ROOT
const repo = resolve(import.meta.dir, "..")
const target = "wasm32-wasip1"
const threads = "wasm32-wasip1-threads"
const fixture = join(import.meta.dir, "fixtures/libc-root-paths.c")
const cli = resolve(repo, "../../tools/program-wasi-command.ts")
const verify = test.skipIf(!process.env.WAFFLE_LIBC_FIXTURES)
const modes = { close: "close", move: "move", node: "node", dup: "dup2", cloexec: "dup3" } as const

async function command(argv: string[], cwd: string) {
  const result = await startOwned(argv, {
    cwd,
    env: process.env,
    timeoutMs: 120_000,
    output: "pipe",
  }).result
  expect(result.stderr).toBe("")
  expect(result.exitCode).toBe(0)
}
async function build(cwd: string, triple: WasiTarget) {
  const { sdk } = resolveWasiSdk(readWasiLibcPin(repo), process.env)
  const sysroot = developmentSysroot(triple) ?? (await pinnedFixtureSysroot(triple, undefined))
  const flags = triple === threads ? ["-pthread", "-Wl,--import-memory", "-Wl,--shared-memory"] : []
  const output = triple + ".wasm"
  await command(
    [
      join(sdk, "bin/clang"),
      "--target=" + triple,
      "--sysroot=" + sysroot.path,
      "--no-wasm-opt",
      "-Wall",
      "-Werror",
      "-O2",
      "-Wl,--max-memory=268435456",
      fixture,
      join(sysroot.path, "lib", triple, "waffle-process.o"),
      "-o",
      output,
    ].concat(flags),
    cwd,
  )
  return output
}
function scoped(module: WebAssembly.Module, mode: string) {
  const fs = new TestVfs()
  fs.writeFile("/one/marker", "a")
  fs.writeFile("/two/marker", "b")
  const supervisor = createWiredSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("unexpected launch")
    },
  }).supervisor
  let memory: WebAssembly.Memory
  let stderr = ""
  const runtime_proc: WebAssembly.ModuleImports = {}
  const wasi = new Wasi({
    fs,
    args: ["paths", mode],
    env: {},
    preopens: { "/a": "/one", "/b": "/two" },
    namespaces: { runtime_proc },
    stdout() {},
    stderr(bytes) {
      stderr += new TextDecoder().decode(bytes)
    },
    sleep() {},
  })
  try {
    const pid = supervisor.createRoot({ descriptors: wasi.descriptors })
    const state = supervisor.get(pid)!
    const abi = new ProcessABI({
      processIdentity: state.processIdentity,
      memory: () => memory,
      descriptors: wasi.descriptors,
      fs,
      pid,
      service: supervisor,
      signals: state,
    })
    Object.assign(runtime_proc, abi.imports)
    installLibcProfile(wasi)
    expect(wasi.state.profiledRoot).toBe(false)
    const instance = new WebAssembly.Instance(module, wasi.imports(module))
    memory = instance.exports.memory as WebAssembly.Memory
    expect(wasi.start(instance), stderr).toBe(0)
  } finally {
    supervisor.dispose()
    wasi.descriptors.dispose()
    fs.close()
  }
}
verify(
  "libc evicts or moves scoped preopens on Waffle and stock Node",
  async () => {
    const cwd = mkdtempSync(join(scratch!, "preopens-"))
    try {
      const wasm = await build(cwd, target)
      const module = new WebAssembly.Module(readFileSync(join(cwd, wasm)))
      for (const mode of [modes.close, modes.dup, modes.cloexec, modes.move]) scoped(module, mode)
      for (const marker of ["a", "b"]) {
        mkdirSync(join(cwd, marker))
        writeFileSync(join(cwd, marker, "marker"), marker)
      }
      for (const mode of [modes.close, modes.node, modes.move]) {
        await command(
          [
            "node",
            "--disable-warning=ExperimentalWarning",
            cli,
            "--dir",
            "/a=" + join(cwd, "a"),
            "--dir",
            "/b=" + join(cwd, "b"),
            "--",
            join(cwd, wasm),
            mode,
          ],
          cwd,
        )
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  },
  180_000,
)
verify(
  "threaded libc resolves absolute operands after close and races cwd with preopen resets",
  async () => {
    const cwd = mkdtempSync(join(scratch!, "root-"))
    try {
      const file = await build(cwd, threads)
      const result = await runLibcGuestFixture(cwd, file, "/bin/paths")
      expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
      expect(result.exit?.code).toBe(0)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  },
  180_000,
)
