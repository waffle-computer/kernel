import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { createRuntime, type PreparedReceipt, type Runtime } from "../index.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { admittedModuleDiagnostics, InterruptModuleCache } from "../interrupt/loader-internal.js"
import { snapshotPreparedReceipts } from "../runtime/program-definition.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createWafflifyTestRuntime } from "./helpers/wafflify-runtime.js"
import { buildRunnerProbes, RunnerProbe } from "./continuation-fork-runners.js"
import { guestModule } from "./threads-guest-module.js"
import { launchThreadedRevision } from "./helpers/leased-thread-launch.js"
import { smallGuest } from "./wafflify-launch-fixture.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const executable = { mode: 0o755 }
const path = "/prepared"
const message = "from a file\n"
const refused = { kind: "start-failed", error: "ENOEXEC" }
const denied = { kind: "start-failed", error: "EACCES" }
const prepare = await loadWafflify()
const { receipt, bytes } = prepare(smallGuest(message), InterruptProfile.Ordinary)

async function output(runtime: Runtime, file: string) {
  const result = await runtime.run(file)
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  return new TextDecoder().decode(result.stdout.bytes)
}

test("runtime creation rejects malformed, stale or conflicting receipts before starting", () => {
  const create = (...preparedReceipts: PreparedReceipt[]) => createRuntime({ preparedReceipts })
  expect(() => create({ ...receipt, revision: receipt.revision + 1 })).toThrow(/revision/)
  expect(() => create({ ...receipt, functions: [[0, 0, 0]] })).toThrow(/runs/)
  expect(() => create(receipt, { ...receipt, functions: [] })).toThrow(/Conflicting/)
  expect(() => create(receipt, { ...receipt, profile: InterruptProfile.Supervised })).toThrow(
    /Conflicting/,
  )
})

for (const construct of [createRuntime, createWafflifyTestRuntime]) {
  test(`${construct.name} snapshots receipts and admits copies and links by content`, async () => {
    const mutable = { ...receipt, output: { ...receipt.output } }
    const preparedReceipts = [mutable, structuredClone(receipt)]
    const runtime = construct({ preparedReceipts })
    onTestFinished(() => runtime.dispose())
    mutable.output.bytes++
    preparedReceipts.length = 0
    const fs = runtime.filesystem
    await fs.writeFile(path, bytes, executable)
    const root = await fs.root("/")
    try {
      await root.symlink(path, "link")
      await root.link("prepared", "hard")
    } finally {
      await root.close()
    }
    await fs.writeFile("/copy", bytes, executable)
    for (const file of [path, "/link", "/hard", "/copy"])
      expect(await output(runtime, file)).toBe(message)
    await fs.chmod(path, 0o644)
    expect((await runtime.run("/link")).exit).toMatchObject(denied)
    await fs.chmod(path, executable.mode)
    await fs.mkdirp("/restricted")
    await runtime.mounts.mount({ type: "tmpfs", at: "/restricted", noexec: true })
    await fs.writeFile("/restricted/file", bytes, executable)
    expect((await runtime.run("/restricted/file")).exit).toMatchObject(denied)
    const changed = bytes.slice()
    changed[changed.length - 1] = 0
    await fs.writeFile(path, changed)
    expect((await runtime.run(path)).exit).toMatchObject(refused)
    await fs.writeFile(path, smallGuest("replacement\n"))
    expect(await output(runtime, path)).toBe("replacement\n")
    expect(await output(runtime, "/copy")).toBe(message)
  })
}

test("registered receipt and previously trusted VFS bytes grant no authority to the next runtime", async () => {
  const first = createRuntime({ preparedReceipts: [receipt] })
  try {
    await first.filesystem.writeFile(path, bytes, executable)
    expect(await output(first, path)).toBe(message)
  } finally {
    await first.dispose()
  }
  const second = createRuntime()
  onTestFinished(() => second.dispose())
  await second.filesystem.writeFile(path, bytes, executable)
  await installPrograms(second, [
    defineProgramPackage({
      name: "registered",
      programs: [{ path: "/registered", prepared: receipt, source: async () => bytes }],
    }),
  ])
  expect(await output(second, "/registered")).toBe(message)
  expect((await second.run(path)).exit).toMatchObject(refused)
})

test("a selected receipt fails closed before reuse or raw fallback", async () => {
  const raw = smallGuest("raw\n")
  const rawReceipt = prepare(raw, InterruptProfile.Ordinary).receipt
  const cases = [
    { ...receipt, output: { ...receipt.output, bytes: bytes.length + 1 } },
    { ...receipt, profile: InterruptProfile.Supervised },
    { ...receipt, fork: ContinuationAbi.fork_profile },
    { ...rawReceipt, output: rawReceipt.source },
  ]
  for (const invalid of cases) {
    const runtime = createRuntime({ preparedReceipts: [invalid] })
    try {
      await runtime.filesystem.writeFile(
        path,
        invalid.output === rawReceipt.source ? raw : bytes,
        executable,
      )
      expect((await runtime.run(path)).exit).toMatchObject(refused)
    } finally {
      await runtime.dispose()
    }
  }
})

test("leased continuation launch restores a child and refuses mixed fork imports", async () => {
  const { prepared } = await buildRunnerProbes()
  const control = prepared[RunnerProbe.CONTROL]!
  const mixed = prepared[RunnerProbe.MIXED]!
  const runtime = createRuntime({ preparedReceipts: [control.receipt, mixed.receipt] })
  onTestFinished(() => runtime.dispose())
  await runtime.filesystem.writeFile(path, control.bytes, executable)
  expect(await output(runtime, path)).toBe("")
  await runtime.filesystem.writeFile(path, mixed.bytes)
  expect((await runtime.run(path)).exit).toMatchObject(refused)
})

for (const mode of ["empty", "disabled"]) {
  test(`leased prepared bytes bypass ${mode} Cache Storage on both compilers`, () => {
    const fixture = fileURLToPath(new URL("./fixtures/prepared-vfs-realm.ts", import.meta.url))
    execFileSync(process.execPath, [fixture, mode], { timeout: CHILD_LIMIT_MS, stdio: "pipe" })
  })
}

test(
  "threaded revision joiners survive cancellation on cold compilation and content reuse",
  async () => {
    const guest = guestModule({
      imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    })
    const threaded = prepare(guest, InterruptProfile.Supervised)
    const runtime = createRuntime({ preparedReceipts: [threaded.receipt] })
    onTestFinished(() => runtime.dispose())
    for (const file of [path, "/copy"]) {
      await runtime.filesystem.writeFile(file, threaded.bytes, executable)
      await launchThreadedRevision(runtime, file, [], "", true)
    }
  },
  SUBPROCESS_TEST_MS * 3,
)

test("the same revision cannot join or hit a different receipt index", async () => {
  const cache = new InterruptModuleCache()
  const receipts = snapshotPreparedReceipts([receipt])
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const inspect = () => InterruptProfile.Ordinary
  const load = (authority?: typeof receipts) =>
    cache.compileRevision(path, bytes.length, async () => bytes, inspect, {
      receipts: authority,
      symbolDiagnostics: true,
    })
  const trusted = cache.compileRevision(
    path,
    bytes.length,
    async () => {
      entered.resolve()
      await release.promise
      return bytes
    },
    inspect,
    { receipts, symbolDiagnostics: true },
  )
  try {
    await entered.promise
    await expect(load()).rejects.toThrow(/__waffle_fatal/)
  } finally {
    release.resolve()
  }
  const module = await trusted
  expect(admittedModuleDiagnostics(module)).toMatchObject({
    sourceSha256: receipt.source.sha256,
    admittedSha256: receipt.output.sha256,
    functions: receipt.functions,
  })
  expect(await load(receipts)).toBe(module)
  const remapped = await load(snapshotPreparedReceipts([{ ...receipt, functions: [] }]))
  expect(admittedModuleDiagnostics(remapped)?.functions).toEqual([])
  await expect(load(snapshotPreparedReceipts([]))).rejects.toThrow(/__waffle_fatal/)
  const wrong = { ...receipt, profile: InterruptProfile.Supervised }
  await expect(load(snapshotPreparedReceipts([wrong]))).rejects.toThrow(/profile/)
})
