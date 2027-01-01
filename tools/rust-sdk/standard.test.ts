import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import type { CommandResult } from "../../packages/waffle/index.ts"
import { processors } from "../../packages/waffle/kernel/abi/processors.ts"
import { MAX_THREADS } from "../../packages/waffle/kernel/tables/layout.ts"
import { ProcessExitKind, Signal } from "../../packages/waffle/proc/types.ts"
import { RrType } from "../../packages/waffle/tests/dns-lab.ts"
import { Names } from "../../packages/waffle/tests/kernel/page/api/network/names.ts"
import { functionNames, PROGRAM_MAX_MEMORY_BYTES } from "../program-build-tools.ts"
import {
  DEFAULT_WASI_TARGET,
  WASI_TARGETS,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "../wasi-libc-install.ts"
import { MINUTE_MS, TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import { testCwd } from "./cwd.ts"
import { run as runCommand } from "./external-project.ts"
import { SHARED_FILES, testMman } from "./mman.ts"
import { profiles, stdFixture } from "./std.ts"
import { RUST_NIGHTLY } from "./target.ts"

const options = { cwd: "/work", deadlineMs: 2 * MINUTE_MS }
const decoder = new TextDecoder()

function expectSuccess(result: CommandResult, output: string) {
  expect(decoder.decode(result.stderr.bytes)).toBe("")
  expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  expect(decoder.decode(result.stdout.bytes)).toBe(output)
}

type Profile = (typeof profiles)[number]

let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "waffle-std-"))
})
afterAll(() => rm(directory, { recursive: true, force: true }), TEST_CAP_MS)

function workload(
  label: string,
  target: WasiTarget,
  exercise: (build: Awaited<ReturnType<typeof stdFixture>>, profile: Profile) => Promise<void>,
) {
  for (const profile of profiles) {
    test(
      `${label} on ${target} (${profile})`,
      async () => {
        const build = await stdFixture(directory, target, testDeadline())
        await exercise(build, profile)
      },
      TEST_CAP_MS,
    )
  }
}

workload(
  "Unix std checks file identity, directory walks and panic",
  DEFAULT_WASI_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "unix", bin: "waffle-unix", profile })
    const path = "/bin/unix"
    const args = ["", "café"]
    const launch = { ...options, env: { PWD: "/forged" } }
    const { run, panic } = await withCommand(path, bytes, async (runtime) => ({
      run: await runtime.run(path, args, launch),
      panic: await runtime.run(path, args.concat("--panic"), launch),
    }))
    expectSuccess(run, "waffle unix ok\n")
    expect(panic.exit).toMatchObject({ kind: ProcessExitKind.SIGNALED, code: Signal.SIGABRT })
    expect(decoder.decode(panic.stdout.bytes)).toBe("waffle panic\n")
    expect(decoder.decode(panic.stderr.bytes)).toContain("waffle intentional panic")
  },
)

workload(
  "Unix sockets resolve names without granting access to the returned addresses",
  DEFAULT_WASI_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "unix", bin: "sockets", profile })
    const path = "/bin/sockets"
    const host = "both.test"
    const missing = "missing.test"
    const names = new Names({ [host]: { A: ["192.0.2.10"], AAAA: ["2001:db8::10"] } })
    const lookup = { ...options, networkEgress: names.way }
    const { found, absent, local } = await withCommand(path, bytes, async (runtime) => ({
      found: await runtime.run(path, [host], lookup),
      absent: await runtime.run(path, [missing], lookup),
      local: await runtime.run(path, [], options),
    }))
    expectSuccess(found, "[2001:db8::10]:80\n192.0.2.10:80\n")
    expectSuccess(absent, "failed to lookup address information: Name does not resolve\n")
    expectSuccess(local, "sockets ok\n")
    for (const name of [host, missing]) {
      expect(new Set(names.about(name).map(({ type }) => type))).toEqual(
        new Set([RrType.A, RrType.AAAA]),
      )
    }
  },
)

workload(
  "Command spawns, waits, replaces itself and searches PATH",
  DEFAULT_WASI_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "process", bin: "process", profile })
    const path = "/bin/test-command"
    const { run, search } = await withCommand(path, bytes, async (runtime) => {
      await runtime.filesystem.mkdirp("/work/child")
      const run = await runtime.run(path, [], { ...options, env: { PATH: "/bin" } })
      await runtime.filesystem.writeFile("/work/child/tool", bytes, { mode: 0o755 })
      const search = await runtime.run(path, ["search"], { ...options, env: { PATH: "/missing" } })
      return { run, search }
    })
    expectSuccess(run, "process ok\n")
    expectSuccess(search, "search ok\n")
  },
)

workload(
  "C and Rust threads join, isolate TLS and recover from stack refusal",
  WASI_THREADS_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "threads", bin: "waffle-threads", profile })
    const path = "/bin/threads"
    const cases = [
      ["joins"],
      ["processors", String(processors())],
      ["stacks", String(MAX_THREADS)],
      ["recovery", String(PROGRAM_MAX_MEMORY_BYTES)],
    ] as const
    const results = await withCommand(path, bytes, async (runtime) => {
      const runs: CommandResult[] = []
      for (const args of cases) runs.push(await runtime.run(path, args, options))
      return runs
    })
    for (const [index, [mode]] of cases.entries()) {
      expectSuccess(results[index], `waffle threads ${mode} ok\n`)
    }
  },
)

/** Runs a program of the process crate on Linux, in an empty directory. */
async function runNative(bin: string) {
  const cwd = await mkdtemp(join(directory, `${bin}-`))
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: join(directory, "native"),
    // The programs report these, and only their own cases may set them.
    VALUE: undefined,
    EXECUTED_BY: undefined,
    KEPT: undefined,
    CHANGING: undefined,
  }
  const manifest = join(import.meta.dir, "process/Cargo.toml")
  const cargo = ["rustup", "run", RUST_NIGHTLY, "cargo", "run", "--locked"]
  const { stdout } = await runCommand(
    { cwd, env, signal: testDeadline() },
    cargo.concat("--manifest-path", manifest, "--bin", bin),
  )
  return stdout
}

const timesOutput = "times ok\n"
const commandsOutput = await readFile(join(import.meta.dir, "process/commands.expected"), "utf8")
const closuresOutput = await readFile(join(import.meta.dir, "process/closures.expected"), "utf8")

test.skipIf(process.platform !== "linux")(
  "Rust libc and std read exact file times on Linux",
  async () => expect(await runNative("times")).toBe(timesOutput),
  TEST_CAP_MS,
)

test.skipIf(process.platform !== "linux")(
  "Command sets groups and sessions and exec() runs closures on Linux",
  async () => expect(await runNative("commands")).toBe(commandsOutput),
  TEST_CAP_MS,
)

const PTR = 12

async function testNames(build: Awaited<ReturnType<typeof stdFixture>>, profile: Profile) {
  const bytes = await build({ project: "unix", bin: "names", profile })
  const path = "/bin/names"
  const hosts = "127.0.0.1 localhost\n192.0.2.20 canonical.test listed.test\n"
  const names = new Names({ "both.test": { A: ["192.0.2.10"], AAAA: ["2001:db8::10"] } })
  const lookup = { ...options, networkEgress: names.way }
  const cases = {
    localhost: "localhost\n127.0.0.1 80 localhost http\n",
    "listed.test": "canonical.test\n192.0.2.20 80 canonical.test http\n",
    "both.test": "both.test\n2001:db8::10 80 unknown\n192.0.2.10 80 unknown\n",
    "missing.test": "unknown\n",
  }
  const { results, interfaces } = await withCommand(path, bytes, async (runtime) => {
    await runtime.filesystem.writeFile("/etc/hosts", hosts)
    const results: CommandResult[] = []
    for (const host of Object.keys(cases))
      results.push(await runtime.run(path, [host, "80"], lookup))
    return { results, interfaces: await runtime.run(path, [], options) }
  })
  // The C library lists only the guest's own loopback link.
  expectSuccess(
    interfaces,
    "lo 127.0.0.1 255.0.0.0\nlo ::1 ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n",
  )
  for (const [index, output] of Object.values(cases).entries())
    expectSuccess(results[index]!, output)
  expect(names.about("10.2.0.192.in-addr.arpa").map(({ type }) => type)).toEqual([PTR])
  expect(names.about("listed.test")).toEqual([])
}

test.skipIf(process.platform !== "linux")(
  "Command runs closures in a child on Linux",
  async () => {
    expect(await runNative("closures")).toBe(closuresOutput)
    expect(await runNative("command-pre-exec")).toBe("")
  },
  TEST_CAP_MS,
)

workload(
  "Command runs closures in a child of a program with threads",
  WASI_THREADS_TARGET,
  async (build, profile) => {
    for (const [bin, output] of [
      ["command-pre-exec", ""],
      ["closures", closuresOutput],
    ]) {
      const bytes = await build({ project: "process", bin, profile })
      const path = `/bin/${bin}`
      const result = await withCommand(path, bytes, (runtime) => runtime.run(path, [], options))
      expectSuccess(result, output)
    }
  },
)

workload(
  "Command refuses closures in a program without threads",
  DEFAULT_WASI_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "process", bin: "closures", profile })
    const path = "/bin/closures"
    const result = await withCommand(path, bytes, (runtime) =>
      runtime.run(path, ["refused"], options),
    )
    expectSuccess(result, "refused: operation not supported on this platform\n")
  },
)

workload(
  "Command refuses another user, group or root beside a closure",
  WASI_THREADS_TARGET,
  async (build, profile) => {
    const bytes = await build({ project: "process", bin: "closures", profile })
    const path = "/bin/closures"
    const result = await withCommand(path, bytes, (runtime) =>
      runtime.run(path, ["identity"], options),
    )
    expectSuccess(result, "uid: refused\ngid: refused\ngroups: refused\nchroot: refused\n")
  },
)

const FORK_CALL = "fork_call"
// A weak name that nothing defines gets a stub, which the linker calls undefined_weak:<name>.
const FORK_CODE = /^(?!undefined_weak:).*(__waffle_fork_|spawn_with_fork|run_child|do_exec)/
// The SDK links libc's fork() for every program, and with threads it brings these along.
const FORK_HOOKS = [
  "__waffle_fork_handler",
  "__waffle_fork_on_longjmp",
  "__waffle_fork_thread_return",
]

/** What a linked program has of the way that runs closures: the kernel's call and functions. */
function forkParts(bytes: Uint8Array<ArrayBuffer>) {
  const module = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(module).map(({ name }) => name)
  const functions = Array.from(functionNames(module).keys())
  expect(functions).not.toBeEmpty()
  return {
    call: imports.includes(FORK_CALL),
    functions: functions.filter((name) => FORK_CODE.test(name) && !FORK_HOOKS.includes(name)),
  }
}

for (const target of WASI_TARGETS) {
  workload("Only a program that names pre_exec links the fork", target, async (build, profile) => {
    for (const bin of ["times", "spawns"]) {
      const bytes = await build({ project: "process", bin, profile })
      expect(forkParts(bytes)).toEqual({ call: false, functions: [] })
    }
    const threads = target === WASI_THREADS_TARGET
    const { call, functions } = forkParts(
      await build({ project: "process", bin: "closures", profile }),
    )
    expect(call).toBe(threads)
    expect(functions.includes("__waffle_fork_call")).toBe(threads)
  })
  workload("Rust libc and std read exact file times", target, async (build, profile) => {
    const bytes = await build({ project: "process", bin: "times", profile })
    const path = "/bin/times"
    const result = await withCommand(path, bytes, (runtime) => runtime.run(path, [], options))
    expectSuccess(result, timesOutput)
  })
  workload(
    "Rust libc lists interfaces and returns canonical and reverse names from hosts and DNS",
    target,
    testNames,
  )
  workload(
    "Command sets groups and sessions and exec() runs closures",
    target,
    async (build, profile) => {
      const bytes = await build({ project: "process", bin: "commands", profile })
      const path = "/bin/commands"
      const result = await withCommand(path, bytes, (runtime) => runtime.run(path, [], options))
      expectSuccess(result, commandsOutput)
    },
  )
  workload("Rust std follows a renamed working directory", target, testCwd)
  workload(
    "Rust memmap2 reads files and reports ENOSYS for shared mappings and memfd",
    target,
    async (build, profile) => {
      await testMman(await build({ project: "process", bin: "mman", profile }))
    },
  )

  test.todo(
    `memfd_create and shared file mapping semantics on ${target}`,
    async () => {
      const build = await stdFixture(directory, target, testDeadline())
      for (const profile of profiles) {
        await testMman(await build({ project: "process", bin: "mman", profile }), SHARED_FILES)
      }
    },
    TEST_CAP_MS,
  )
}
