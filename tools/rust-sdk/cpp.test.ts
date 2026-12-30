import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "bun:test"
import { functionNames } from "../program-build-tools.ts"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import {
  commands,
  file,
  invoke,
  json,
  privateTarget,
  project,
  type Project,
} from "./external-project.ts"
import { install } from "./install.ts"

const args = [json, "--max-memory", "1073741824", "--stack-size", "8388608", "--cpp"]

async function mixedProject(cwd: string) {
  await project(
    cwd,
    "mixed",
    `[dependencies]
bridge = { path = "bridge" }
[build-dependencies]
native = { path = "native" }
[features]
conflict = ["bridge/conflict"]`,
    'fn main() { println!("{}", bridge::check(1024)); }',
  )
  await file(cwd, "build.rs", "fn main() { assert_eq!(native::check(512), 512); }")
  await file(cwd, "examples/plain.rs", "fn main() {}")
  await file(
    cwd,
    "bridge/Cargo.toml",
    `[package]
name = "bridge"
version = "0.1.0"
edition = "2024"
[dependencies]
native = { path = "../native" }
[features]
conflict = ["native/conflict"]`,
  )
  await file(cwd, "bridge/src/lib.rs", "pub use native::check;")
  await cp(join(import.meta.dir, "cpp"), join(cwd, "native"), { recursive: true })
  await file(
    cwd,
    "native/Cargo.toml",
    `[package]
name = "native"
version = "0.1.0"
edition = "2024"
[lib]
path = "lib.rs"
[build-dependencies]
cc = "=1.8.0"
[features]
conflict = []`,
  )
}

async function checkClocks(executable: string, used: boolean) {
  const bytes = new Uint8Array(await readFile(executable))
  const names = functionNames(new WebAssembly.Module(bytes))
  assert.equal(names.has("__clock") || names.has("clock"), used)
  for (const symbol of ["times", "getrusage"]) assert.equal(names.has(symbol), used, symbol)
  return bytes
}

async function executeMixed(executable: string) {
  const path = "/bin/mixed"
  let output: string | undefined
  await withCommand(path, await checkClocks(executable, true), async (runtime) => {
    const result = await runtime.run(path, [], { cwd: "/work", deadlineMs: 60_000 })
    assert.equal(new TextDecoder().decode(result.stderr.bytes), "")
    assert.equal(result.exit?.code, 0)
    output = new TextDecoder().decode(result.stdout.bytes)
  })
  assert.equal(output, "1024\n")
}

async function checkMixed(input: Project) {
  const [cold] = commands(await invoke(input, args))
  assert.equal(cold.fresh, false)
  await executeMixed(cold.executable)
  const frozen = args.concat("--frozen")
  const [warm] = commands(await invoke(input, frozen))
  assert.equal(warm.fresh, true)
  await executeMixed(warm.executable)
  const [plain] = commands(await invoke(input, frozen.concat("--example", "plain")))
  await checkClocks(plain.executable, false)
  for (const fresh of [false, true]) {
    const bad = await invoke(
      input,
      frozen.concat("--features", "conflict"),
      /native.*rustc-link-lib=static:\+bundle=c\+\+/,
    )
    const events = bad.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(events.find((item) => item.executable === cold.executable)?.fresh, fresh)
  }
}

const includePaths = ["CPATH", "C_INCLUDE_PATH", "CPLUS_INCLUDE_PATH"]

async function rejectInheritedSettings(input: Project) {
  const flags = ["CFLAGS", "CXXFLAGS", "TARGET_CFLAGS", "TARGET_CXXFLAGS"]
  for (const key of flags.concat(includePaths)) {
    const value = includePaths.includes(key) ? input.cwd : "-fpack-struct=1"
    const env = { ...input.env, [key]: value }
    await invoke({ ...input, env }, args, new RegExp(`Remove ${key}`))
    await invoke(
      input,
      args.concat("--config", `env.${key}=${JSON.stringify(value)}`),
      new RegExp(`Remove env\\.${key}`),
    )
  }
}

test(
  "the SDK rejects an empty relative include path before Cargo resolves it",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "waffle-relative-includes-"))
    try {
      const signal = testDeadline()
      const host = process.env.WAFFLE_TEST_HOST ?? (await install(join(cwd, "install"), signal))
      const env = { ...process.env, PATH: dirname(host) + ":" + process.env.PATH }
      await project(cwd, "includes")
      for (const key of includePaths) {
        await file(cwd, ".cargo/config.toml", `[env]\n${key} = { value = "", relative = true }`)
        await invoke({ cwd, env, signal }, args, new RegExp(`Remove env\\.${key}`))
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)

test(
  "only the SDK selects the guest C++ runtime, including on cached transitive links",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-cpp-"))
    try {
      const signal = testDeadline()
      const host = process.env.WAFFLE_TEST_HOST ?? (await install(join(scratch, "install"), signal))
      const cwd = join(scratch, "mixed project")
      await mixedProject(cwd)
      const env = {
        ...process.env,
        PATH: dirname(host) + ":" + process.env.PATH,
        HOST_CXXFLAGS: "-DHOST_ONLY",
        CXXSTDLIB: "stdc++",
        CARGO_TARGET_DIR: join(scratch, privateTarget),
      }
      const input = { cwd, signal, env }
      await rejectInheritedSettings(input)
      await invoke(
        input,
        args.concat("--config", 'env.CXXFLAGS_wasm32_unknown_waffle="-fexceptions"'),
        /Remove env.CXXFLAGS_wasm32_unknown_waffle/,
      )
      await invoke(
        { ...input, env: { ...env, [`CXXSTDLIB_${privateTarget}`]: "c++" } },
        args,
        /Remove CXXSTDLIB_/,
      )
      await checkMixed(input)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
