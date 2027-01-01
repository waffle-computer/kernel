import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ENOSYS } from "../../packages/waffle/core/control/errno.ts"
import { ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { MINUTE_MS } from "./caps.ts"
import { commandBytes, withUnknownImport } from "./std.ts"
import { privateLibrary, type Library } from "./library.ts"
import { withCommand } from "./command.ts"

type Probe = Parameters<typeof commandBytes>[0] & { sdk: Library }

const command = "/bin/abi"
const decoder = new TextDecoder()

export async function runAbi(bytes: Uint8Array<ArrayBuffer>) {
  const result = await withCommand(command, bytes, (runtime) =>
    runtime.run(command, [], { cwd: "/work", deadlineMs: MINUTE_MS }),
  )
  assert.ok(result, "ABI command did not run")
  assert.equal(result.exit?.kind, ProcessExitKind.EXITED, JSON.stringify(result.exit))
  return {
    code: result.exit.code,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
  }
}

async function expectGuestFailure(bytes: Uint8Array<ArrayBuffer>, diagnostic: RegExp) {
  const result = await runAbi(bytes)
  assert.match(result.stderr, diagnostic)
  assert.equal(result.code, 1)
  assert.equal(result.stdout, "")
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

async function rejectBuild(probe: Probe, ...expected: readonly RegExp[]) {
  let stderr = ""
  await assert.rejects(
    commandBytes({
      ...probe,
      diagnostics: (chunk) => {
        stderr += chunk
      },
    }),
    /Cargo/,
  )
  for (const diagnostic of expected) assert.match(stderr, diagnostic)
}

const rejectPrototype = (probe: Probe, diagnostic: RegExp) =>
  rejectBuild(probe, /oracle\.c/, diagnostic)

export async function checkNegativeControls(
  request: Probe,
  bytes: Uint8Array<ArrayBuffer>,
  directory: string,
) {
  const sdk = await privateLibrary(request.sdk, join(directory, "negative-sdk"))
  const probe = { ...request, sdk, targetDirectory: join(directory, "negative-target") }
  await assert.rejects(runAbi(withUnknownImport(bytes)), /unsupported import unknown_proc/)
  // Only the socket object defines res_init. The other calls fall back to libc's weak refusals.
  const detached = { ...probe, omitSockets: true }
  await rejectBuild(detached, /undefined symbol: res_init/)
  await expectGuestFailure(
    await commandBytes({
      ...detached,
      args: probe.args.concat("--features", "weak-resolver"),
    }),
    new RegExp(String.raw`^src/sockets\.rs line \d+, errno ${ENOSYS}\n$`),
  )
  const root = join(sdk.libc, "src/new")
  await alterBinding(
    join(root, "waffle/process.rs"),
    "Padding<[c_ulong; 30]>",
    "Padding<[c_ulong; 29]>",
    async () => {
      await expectGuestFailure(
        await commandBytes(probe),
        /^sizeof\(sigset_t\) differs, C 128, Rust 124\n$/,
      )
    },
  )
  const pthread = join(root, "common/wasi_pthread.rs")
  await alterBinding(
    pthread,
    "pthread_cond_t { __i: [0; 12] }",
    "pthread_cond_t { __i: [1; 12] }",
    async () => {
      await expectGuestFailure(await commandBytes(probe), /^PTHREAD_COND_INITIALIZER differs\n$/)
    },
  )
  await alterBinding(
    join(root, "common/wasi_libc.rs"),
    "request: c_int, ...",
    "request: c_int, arg: *const c_int",
    () => rejectPrototype(probe, /&ioctl differs from/),
  )
  // Both the normal and missing-sockets links belong to this disposable SDK.
  const slots = await readdir(join(directory, "linkers"), { withFileTypes: true })
  assert.equal(slots.filter((entry) => entry.isDirectory()).length, 2)
  assert.equal(slots.filter((entry) => entry.name.endsWith(".lock")).length, 2)
  await alterBinding(pthread, "clock_id: clockid_t)", "clock_id: *mut clockid_t)", () =>
    rejectPrototype(probe, /&pthread_condattr_setclock differs from/),
  )
  const identity = join(root, "waffle/identity.rs")
  await alterBinding(
    join(root, "waffle/fs.rs"),
    "st_mtime_nsec: c_long",
    "st_mtime_nsec: c_int",
    () => rejectPrototype(probe, /st_mtim\.tv_nsec differs from/),
  )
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
