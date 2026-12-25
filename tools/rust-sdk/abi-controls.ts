import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import type { Runtime } from "../../packages/waffle/index.ts"
import { commandBytes } from "./std.ts"
import { privateLibrary, type Library } from "./library.ts"
import { withCommand } from "./command.ts"

type Probe = Parameters<typeof commandBytes>[0] & { sdk: Library }

async function expectGuestFailure(bytes: Uint8Array<ArrayBuffer>, diagnostic: RegExp) {
  const exercise = async (runtime: Runtime): Promise<void> => {
    const result = await runtime.run("/bin/abi", [], { cwd: "/work", deadlineMs: 60_000 })
    assert.notEqual(result.exit?.code, 0)
    assert.match(new TextDecoder().decode(result.stderr.bytes), diagnostic)
  }
  await withCommand("/bin/abi", bytes, exercise, "posix_fallocate")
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

async function rejectPrototype(probe: Probe, diagnostic: RegExp) {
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
  assert.match(stderr, /oracle\.c/)
  assert.match(stderr, diagnostic)
}

export async function checkNegativeControls(
  request: Probe,
  bytes: Uint8Array<ArrayBuffer>,
  directory: string,
) {
  const sdk = await privateLibrary(request.sdk, join(directory, "negative-sdk"))
  const probe = { ...request, sdk, targetDirectory: join(directory, "negative-target") }
  const stray = Buffer.from(bytes)
  const start = stray.indexOf("runtime_proc")
  assert.ok(start >= 0)
  stray.write("unknown_proc", start)
  const abi = inspectDefaultLauncherAbi(stray, { rewritten: false })
  assert.ok(!abi.valid && abi.reason.includes("unsupported import unknown_proc"))
  await expectGuestFailure(
    await commandBytes({ ...probe, omitSockets: true }),
    /src\/sockets.rs line/,
  )
  const root = join(sdk.libc, "src/new")
  await alterBinding(
    join(root, "waffle/process.rs"),
    "128 / size_of::<c_ulong>()",
    "1",
    async () => {
      await expectGuestFailure(
        await commandBytes(probe),
        /sizeof\(sigset_t\) differs, C 128, Rust 4/,
      )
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
