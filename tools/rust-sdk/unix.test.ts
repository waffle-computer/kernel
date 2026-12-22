import { withCommand } from "./command.ts"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { BrowserProcessBroker } from "../../packages/waffle/browser/process-broker.ts"
import { ErrnoName } from "../../packages/waffle/core/control/errno-name.ts"
import { InterruptProfile } from "../../packages/waffle/core/interrupt-profile.ts"
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { loadWafflify } from "../../packages/waffle/interrupt/wafflify-prepare.ts"
import { WasmForkImport } from "../../packages/waffle/memory/wasm-format.ts"
import { Signal } from "../../packages/waffle/proc/types.ts"
import { runCommandCwdIntegration } from "../../packages/waffle/tests/fixtures/command-cwd-integration.ts"
import { loadWafflifyPreparation, stripWasmNames } from "../program-build-tools.ts"
import { DEFAULT_WASI_TARGET } from "../wasi-libc-install.ts"
import { testSockets } from "./sockets.ts"
import { testCwd } from "./cwd.ts"
import { testMman } from "./mman.ts"
import { profiles, stdFixture } from "./std.ts"

const args = ["", "café"]
const options = { cwd: "/work", env: { PWD: "/forged" } }
const command = "/bin/unix"
const ok = { kind: "exited", code: 0 }
const forkImports = new Set<string>(Object.values(WasmForkImport))

async function testPrivateCommand(guestBytes: Uint8Array<ArrayBuffer>) {
  await withCommand(command, guestBytes, async (runtime) => {
    const decoder = new TextDecoder()
    const run = await runtime.run(command, args, { ...options, deadlineMs: 120_000 })
    expect(decoder.decode(run.stderr.bytes)).toBe("")
    expect(run.exit).toMatchObject(ok)
    expect(decoder.decode(run.stdout.bytes)).toBe("waffle unix ok\n")
    const panic = await runtime.run(command, args.concat("--panic"), {
      ...options,
      deadlineMs: 30_000,
    })
    expect(panic.exit).toMatchObject({ kind: "signaled", code: Signal.SIGABRT })
    expect(decoder.decode(panic.stdout.bytes)).toBe("waffle panic\n")
    expect(decoder.decode(panic.stderr.bytes)).toContain("waffle intentional panic")
  })
}

async function testStartup(guestBytes: Uint8Array<ArrayBuffer>) {
  const input = { ...options, guestBytes, files: { "/work/preexisting": "exists" } }
  const exec = await runCommandCwdIntegration({
    ...input,
    mode: "exec-stdout-only",
    args: args.concat("--stdout-only"),
  })
  expect(exec.errors).toEqual([])
  expect(exec.result).toMatchObject(ok)
  expect(exec.output).toBe("waffle stdout ok\n")
  const inherited = await runCommandCwdIntegration({
    ...input,
    mode: "spawn",
    inheritOutputAt: 3,
    args: args.concat("--fd3"),
  })
  expect(inherited.errors).toEqual([])
  expect(inherited.result).toMatchObject(ok)
  expect(inherited.output).toBe("inherited\nwaffle fd3 ok\n")
}

function verifyPrivateImports(bytes: Uint8Array<ArrayBuffer>) {
  for (const entry of WebAssembly.Module.imports(new WebAssembly.Module(bytes))) {
    assert.ok(!["runtime_net", "env", "wasi"].includes(entry.module), entry.name)
    assert.notEqual(entry.module, ContinuationAbi.imports.intrinsic_module)
    assert.ok(!forkImports.has(entry.name), entry.name)
    assert.doesNotMatch(entry.name, /_Unwind_|__wbindgen/)
  }
}

async function testProcesses(bytes: Uint8Array<ArrayBuffer>) {
  const path = "/bin/test-command"
  const diagnostics: unknown[] = []
  await withCommand(
    path,
    bytes,
    async (runtime) => {
      await runtime.filesystem.mkdirp("/work/child")
      const run = await runtime.run(path, [], {
        cwd: "/work",
        env: { PATH: "/bin" },
        deadlineMs: 90_000,
      })
      expect(new TextDecoder().decode(run.stderr.bytes)).toBe("")
      expect(run.exit).toMatchObject(ok)
      expect(new TextDecoder().decode(run.stdout.bytes)).toBe("process ok\n")
      await runtime.filesystem.writeFile("/work/child/tool", bytes, { mode: 0o755 })
      const search = await runtime.run(path, ["search"], {
        cwd: "/work",
        env: { PATH: "/missing" },
        deadlineMs: 90_000,
      })
      expect(new TextDecoder().decode(search.stderr.bytes)).toBe("")
      expect(search.exit).toMatchObject(ok)
      expect(new TextDecoder().decode(search.stdout.bytes)).toBe("search ok\n")
    },
    {
      processHost: (options) =>
        new BrowserProcessBroker({ ...options, onError: (error) => diagnostics.push(error) }),
    },
  )
  // Failed admission is observable on both sides of the host-to-WASI errno translation.
  expect(diagnostics).toMatchObject([
    { code: ErrnoName.ENOENT },
    { code: ErrnoName.EACCES },
    { code: ErrnoName.ENOEXEC },
    { code: ErrnoName.EACCES },
  ])
}

async function testFork(raw: Uint8Array<ArrayBuffer>) {
  const transform = await loadWafflify()
  const { bytes, receipt } = transform(stripWasmNames(raw), InterruptProfile.Ordinary)
  expect(receipt.fork).toBe(ContinuationAbi.fork_profile)
  const path = "/bin/fork"
  await withCommand(
    path,
    bytes,
    async (runtime) => {
      const result = await runtime.run(path, [], { deadlineMs: 60_000 })
      expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
      expect(result.exit).toMatchObject(ok)
      expect(new TextDecoder().decode(result.stdout.bytes)).toBe("fork ok\n")
    },
    { prepared: receipt },
  )
}

async function testIpc(bytes: Uint8Array<ArrayBuffer>) {
  const path = "/bin/ipc"
  await withCommand(path, bytes, async (runtime) => {
    const result = await runtime.run(path, [], { deadlineMs: 60_000 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject(ok)
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("ipc ok\n")
  })
}

async function verifyPrivateStd(directory: string) {
  const build = await stdFixture(directory, DEFAULT_WASI_TARGET, testDeadline())
  for (const profile of profiles) {
    await testCwd(build, profile)
    const bytes = await build({ project: "unix", bin: "waffle-unix", profile })
    verifyPrivateImports(bytes)
    await testPrivateCommand(bytes)
    await testStartup(bytes)
    const processBytes = await build({ project: "process", bin: "process", profile })
    verifyPrivateImports(processBytes)
    await testProcesses(processBytes)
    await testFork(await build({ project: "process", bin: "fork", profile }))
    await testIpc(await build({ project: "process", bin: "ipc", profile }))
    await testMman(await build({ project: "process", bin: "mman", profile }))
    await testSockets(await build({ project: "unix", bin: "sockets", profile }))
    if (profile !== "release") continue
    const preparation = await loadWafflifyPreparation()
    for (const raw of [bytes, processBytes]) {
      const prepared = preparation.prepare(stripWasmNames(raw))
      verifyPrivateImports(new Uint8Array(prepared.bytes))
    }
  }
}

test(
  "private Unix std runs locked same-file, walkdir, subprocesses, fork and sockets in debug and fat LTO",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-std-"))
    try {
      await verifyPrivateStd(scratch)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
