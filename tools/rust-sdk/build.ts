import assert from "node:assert/strict"
import { basename, dirname, join, resolve } from "node:path"
import { readFile, realpath } from "node:fs/promises"
import {
  developmentSysroot,
  localFixtureSysroot,
  pinnedFixtureSysroot,
} from "../../packages/waffle/scripts/fixture-sysroot.ts"
import { THREAD_MAX_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import {
  cargoCommandEnvironment,
  rustProcessLink,
  VerificationMode,
  verifyWasiGuest,
  wasiBuildConfiguration,
} from "../program-build-tools.ts"
import { WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { RUST_NIGHTLY, writeWaffleTarget } from "./target.ts"

const root = resolve(import.meta.dir, "../..")
const waffle = join(root, "packages/waffle")

export function commandToolchain(directory: string, target: WasiTarget) {
  const local = developmentSysroot(target)?.path
  return configureToolchain(directory, target, local)
}

async function configureToolchain(directory: string, target: WasiTarget, local?: string) {
  local ??= developmentSysroot(target)?.path
  const installed = local
    ? localFixtureSysroot(target, local)
    : await pinnedFixtureSysroot(target, undefined)
  const config = wasiBuildConfiguration(
    { root, waffle, target, sysroot: local },
    { profile: true, sockets: true },
  )
  assert.equal(installed.path, await realpath(config.sysroot))
  const spec = await writeWaffleTarget(directory, target)
  const stem = basename(spec, ".json")
  const lib = dirname(config.processObject)
  const threaded = target === WASI_THREADS_TARGET
  const sysroot = `--sysroot=${installed.path}`
  const cFlags = threaded ? config.cFlags.concat("-pthread") : config.cFlags
  const link = [sysroot, "-Wl,--fatal-warnings", join(lib, "waffle-locks.o")].concat(
    config.cLinkFlags,
  )
  if (threaded) {
    // --undefined extracts archive members, but section GC drops an unused spawn import.
    link.push("-pthread", "-Wl,--export=__wasi_thread_spawn,--export=wasi_thread_start")
  } else {
    // Section GC discards the continuation imports and arena unless the command calls fork.
    link.push(join(lib, "waffle-continuation-fork.o"))
  }
  const map = join(directory, `${stem}.map`)
  link.push(`-Wl,-Map,${map}`)
  const host: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CARGO_HOME: process.env.CARGO_HOME,
    RUSTUP_HOME: process.env.RUSTUP_HOME,
    TMPDIR: directory,
    WAFFLE_C_SYSROOT: installed.path,
  }
  const rustflags = link.map(
    (arg) => `-Clink-arg=${arg === config.processObject ? rustProcessLink : arg}`,
  )
  const env = cargoCommandEnvironment(
    host,
    join(directory, "target"),
    { ...config, cFlags, rustflags },
    stem,
  )
  return { spec, stem, env, map, lib }
}

export async function buildMixed(directory: string, target: WasiTarget, cwd: string) {
  const { spec, stem, env, map, lib } = await configureToolchain(directory, target)
  await runOwned(
    [
      "rustup",
      "run",
      RUST_NIGHTLY,
      "cargo",
      "-Zjson-target-spec",
      "-Zbuild-std=core",
      "build",
      "--locked",
      "--target",
      spec,
    ],
    { cwd, env },
  )
  const symbols = await verifyLink(map, lib)
  assert.ok(symbols.includes(":(check_command)"))
  return readCommand(join(directory, "target", stem, "debug/mixed-command.wasm"), target)
}

export async function readCommand(
  path: string,
  target: WasiTarget,
  requiredImports?: readonly string[],
) {
  verifyWasiGuest(path, {
    target,
    profile: VerificationMode.Shared,
    threadMaximumPages: target === WASI_THREADS_TARGET ? THREAD_MAX_MEMORY_PAGES : undefined,
    requiredImports,
  })
  return new Uint8Array(await readFile(path))
}

export async function verifyLink(map: string, lib: string) {
  const symbols = await readFile(map, "utf8")
  const starts = symbols.split("\n").filter((line) => line.endsWith(":(_start)"))
  assert.equal(starts.length, 1)
  assert.ok(starts[0]?.endsWith(`${lib}/crt1-command.o:(_start)`))
  assert.ok(symbols.includes(`${lib}/libc.a(__main_void.c.obj):(__main_void)`))
  assert.ok(symbols.includes(":(__main_argc_argv)"))
  for (const line of symbols.split("\n")) {
    if (line.includes("/libc.a(")) assert.ok(line.includes(`${lib}/libc.a(`), line)
  }
  return symbols
}
