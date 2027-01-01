import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import {
  DEFAULT_WASI_TARGET,
  WASI_TARGETS,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "../wasi-libc-install.ts"
import { COMMAND_CAP_MS, MINUTE_MS, TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import { profiles, stdFixture, withUnknownImport } from "./std.ts"

const project = "locks"
const crate = join(import.meta.dir, project)
const decoder = new TextDecoder()

type Case = readonly [bin: string, ...args: string[]]
const locks: Case = ["locks", "locks"]
const threads: Case = ["locks", "threads"]
const atfork: Case = ["atfork"]
const threadFork: Case = ["thread-fork"]

function casesOn(target: WasiTarget): readonly Case[] {
  return target === WASI_THREADS_TARGET ? [locks, threads, atfork, threadFork] : [locks, atfork]
}

const linux = new Map<Case, string>()
let directory: string

/** Native Linux is the oracle. The same source runs there with the published libc crate. */
async function runNative(signal: AbortSignal) {
  const target = join(directory, "native")
  await runOwned(["cargo", "build", "--locked"], {
    cwd: crate,
    env: { ...process.env, CARGO_TARGET_DIR: target },
    signal,
    timeoutMs: COMMAND_CAP_MS,
  })
  for (const program of [locks, threads, atfork, threadFork]) {
    const [bin, ...args] = program
    const result = await startOwned([join(target, "debug", bin)].concat(args), {
      cwd: directory,
      env: process.env,
      signal,
      timeoutMs: MINUTE_MS,
      output: "pipe",
    }).result
    expect({ program, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
      program,
      exitCode: 0,
      stderr: "",
    })
    linux.set(program, result.stdout)
  }
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "waffle-locks-"))
  await runNative(testDeadline())
}, TEST_CAP_MS)
afterAll(() => rm(directory, { recursive: true, force: true }), TEST_CAP_MS)

type Build = Awaited<ReturnType<typeof stdFixture>>

async function check(build: Build, program: Case, profile: (typeof profiles)[number]) {
  const [bin, ...args] = program
  const command = `/bin/${bin}`
  const bytes = await build({ project, bin, profile })
  const result = await withCommand(command, bytes, (runtime) =>
    runtime.run(command, args, { cwd: "/work", deadlineMs: MINUTE_MS }),
  )
  expect({
    program,
    exit: result.exit,
    stderr: decoder.decode(result.stderr.bytes),
    stdout: decoder.decode(result.stdout.bytes),
  }).toEqual({
    program,
    exit: { kind: ProcessExitKind.EXITED, code: 0, status: 0 },
    stderr: "",
    stdout: linux.get(program)!,
  })
}

test(
  "a command that forks cannot run with an import nobody supplies",
  async () => {
    const [bin] = atfork
    const command = `/bin/${bin}`
    const build = await stdFixture(directory, DEFAULT_WASI_TARGET, testDeadline())
    const bytes = withUnknownImport(await build({ project, bin, profile: "debug" }))
    const run = withCommand(command, bytes, (runtime) => runtime.run(command, []))
    await expect(run).rejects.toThrow(/unsupported import unknown_proc/)
  },
  TEST_CAP_MS,
)

for (const target of WASI_TARGETS) {
  for (const profile of profiles) {
    test(
      `pthread locks and parking_lot_core answer as on Linux on ${target} (${profile})`,
      async () => {
        const build = await stdFixture(directory, target, testDeadline())
        for (const program of casesOn(target)) await check(build, program, profile)
      },
      TEST_CAP_MS,
    )
  }
}
