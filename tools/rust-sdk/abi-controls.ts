import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { withCommand } from "./command.ts"

interface Probe {
  readonly project: { cwd: string; env: NodeJS.ProcessEnv }
  readonly build: string[]
  readonly lib: string
  readonly sdk: { libc: string }
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly output: string
}

async function expectGuestFailure(output: string, diagnostic: RegExp) {
  const bytes = new Uint8Array(await readFile(output))
  await withCommand("/bin/abi", bytes, async (runtime) => {
    const result = await runtime.run("/bin/abi", [], { cwd: "/work", deadlineMs: 60_000 })
    assert.notEqual(result.exit?.code, 0)
    assert.match(new TextDecoder().decode(result.stderr.bytes), diagnostic)
  })
}

async function checkWeakFallback({ build, project, output, lib }: Probe) {
  const flags = project.env.CARGO_ENCODED_RUSTFLAGS!.split("\x1f")
  const socket = `-Clink-arg=${lib}/waffle-sockets.o`
  assert.ok(flags.includes(socket))
  const without = flags.filter((flag) => flag !== socket)
  const env = { ...project.env, CARGO_ENCODED_RUSTFLAGS: without.join("\x1f") }
  await runOwned(build, { ...project, env })
  await expectGuestFailure(output, /src\/sockets.rs line/)
}

async function alterBinding(
  file: string,
  old: string,
  replacement: string,
  verify: () => Promise<void>,
) {
  const source = await readFile(file, "utf8")
  assert.ok(source.includes(old), old)
  try {
    await writeFile(file, source.replace(old, replacement))
    await verify()
  } finally {
    await writeFile(file, source)
  }
}

async function rejectPrototype({ project, build }: Probe, diagnostic: RegExp) {
  const { result } = startOwned(build, { ...project, output: "pipe", timeoutMs: 300_000 })
  const { stopped, exitCode, stderr } = await result
  assert.ok(!stopped && exitCode !== 0)
  assert.match(stderr, /oracle\.c/)
  assert.match(stderr, diagnostic)
}

/** Corrupt only the private copy. The shared probe must still build from the original binding. */
export async function checkNegativeControls(probe: Probe) {
  const { bytes, project, sdk, build, output } = probe
  const stray = Buffer.from(bytes)
  const start = stray.indexOf("runtime_proc")
  assert.ok(start >= 0)
  stray.write("unknown_proc", start)
  const abi = inspectDefaultLauncherAbi(stray, { rewritten: false })
  assert.ok(!abi.valid && abi.reason.includes("unsupported import unknown_proc"))
  await checkWeakFallback(probe)
  const root = join(sdk.libc, "src/new")
  await alterBinding(
    join(root, "waffle/process.rs"),
    "128 / size_of::<c_ulong>()",
    "1",
    async () => {
      await runOwned(build, project)
      await expectGuestFailure(output, /sizeof\(sigset_t\) differs, C 128, Rust 4/)
    },
  )
  await alterBinding(
    join(root, "common/wasi_libc.rs"),
    "request: c_int, ...",
    "request: c_int, arg: *const c_int",
    () => rejectPrototype(probe, /&ioctl differs from/),
  )
  const identity = join(root, "waffle/identity.rs")
  await alterBinding(identity, "getgroups(size: c_int", "getgroups(size: size_t", () =>
    rejectPrototype(probe, /&getgroups differs from/),
  )
  await alterBinding(identity, "getlogin() -> *mut", "getlogin() -> *const", () =>
    rejectPrototype(probe, /&getlogin differs from/),
  )
  await alterBinding(identity, "getlogin_r(buf: *mut", "getlogin_r(buf: *const", () =>
    rejectPrototype(probe, /&getlogin_r differs from/),
  )
}
