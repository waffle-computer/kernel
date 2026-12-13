import { afterEach, expect, test } from "bun:test"
import { linkSync, readdirSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EACCES } from "../core/control/errno.js"
import type { DescriptorTable } from "../core/descriptors.js"
import { createRuntime, Errno } from "../index.js"
import { installPrograms, type ProgramPackage } from "../programs/index.js"
import { untilObserved } from "../testing/page-wait.js"
import type { VfsExecutableLease } from "../vfs/types.js"
import { hasCleanCtime } from "../vfs/hostfs/fs-types.js"
import { VfsEngine } from "../vfs/engine.js"
import { HostDirectoryDriver, type HostDirectoryOptions } from "../vfs/hostfs/driver.js"
import { preview1CommandBytes } from "./fixtures/preview1-command.js"
import { createProgramShell } from "./fixtures/program-shell.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { greetingWasm } from "./interrupt-admitted-fixture.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { makeHostScratch } from "./support/host-tree.js"
import { HOST_MOUNT, hostCallsWith, inHost, rejectsWith } from "./support/hostfs-harness.js"

const hostTest = test.skipIf(process.platform !== "linux")
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const release of cleanup.splice(0).toReversed()) await release()
})

const tool = inHost("tool")
const executable = { mode: 0o755 }
const pkg = (path: string, aliases?: string[]): ProgramPackage => ({
  name: "tools",
  programs: [{ path, aliases, source: async () => preview1CommandBytes() }],
})

async function setup(Engine = VfsEngine) {
  const scratch = makeHostScratch()
  cleanup.push(scratch.remove)
  const tables: DescriptorTable[] = []
  cleanup.push(() => {
    for (const table of tables) table.dispose()
  })
  let engine!: VfsEngine
  const Kernel = kernelWorkerClass({
    host: {
      createEngine: (tmpfsBudget) => (engine = new Engine({ tmpfsBudget })),
    },
  })
  const runtime = createRuntime({ workers: { fs: () => new Kernel() as unknown as Worker } })
  cleanup.push(() => runtime.dispose())
  // The installer must be able to write here again after the host mount is gone.
  await runtime.filesystem.mkdirp(HOST_MOUNT)
  const mount = async (options?: HostDirectoryOptions) => {
    const driver = await HostDirectoryDriver.open(scratch.path, options)
    cleanup.push(() => driver.release())
    const mounted = await engine.mount({ at: HOST_MOUNT, driver })
    return () => engine.unmount(mounted.id)
  }
  return { runtime, dir: scratch.path, mount, shell: () => createProgramShell(runtime, tables) }
}

hostTest("install refuses a new marker and its missing parents on the host", async () => {
  const { runtime, dir, mount } = await setup()
  await mount()
  await rejectsWith(installPrograms(runtime, [pkg(tool)]), Errno.ENOTSUP)
  const parent = await runtime.filesystem.root("/")
  cleanup.push(() => parent.close())
  await parent.symlink(HOST_MOUNT, "alias")
  await rejectsWith(installPrograms(runtime, [pkg("/alias/bin/tool")]), Errno.ENOTSUP)
  expect(readdirSync(dir)).toEqual([])
})

hostTest("install refuses even a matching host marker and rolls back earlier aliases", async () => {
  const { runtime, dir, mount } = await setup()
  const local = "/bin/tool"
  const marker = `waffle program: tools ${local}\n`
  writeFileSync(join(dir, "tool"), marker, executable)
  const unmount = await mount()
  const packages = [pkg(local, [tool])]
  await rejectsWith(installPrograms(runtime, packages), Errno.ENOTSUP)
  expect(await runtime.filesystem.lookup(local)).toBeUndefined()
  expect(await runtime.filesystem.readFile(tool)).toEqual(new TextEncoder().encode(marker))
  await unmount()
  const installed = await installPrograms(runtime, packages)
  await installed.dispose()
})

hostTest(
  "a host mount hides a binding until unmount and leaves other executables alone",
  async () => {
    const { runtime, dir, mount, shell } = await setup()
    writeFileSync(join(dir, "tool"), preview1CommandBytes(), executable)
    writeFileSync(join(dir, "raw"), preview1CommandBytes(), executable)
    symlinkSync("raw", join(dir, "link"))
    let launches = 0
    const installation = await installPrograms(runtime, [pkg(tool, [inHost("link")])], {
      launcher(context) {
        launches++
        context.started()
        context.exit(7)
        return { terminate() {} }
      },
    })
    const root = await shell()
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "exited", code: 7 })
    const unmount = await mount()
    expect(await root.access(inHost("raw"))).toBe(0)
    expect(await root.exec(inHost("raw"), ["raw"])).toMatchObject({ kind: "exited", code: 0 })
    expect(await root.access(tool)).toBe(-EACCES)
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "start-failed", error: "EACCES" })
    expect(await root.access(inHost("link"))).toBe(-EACCES)
    expect(launches).toBe(1)
    await runtime.filesystem.drain()
    await unmount()
    expect(await root.exec(tool, ["tool"])).toMatchObject({ kind: "exited", code: 7 })
    await installation.dispose()
  },
)

hostTest("a direct registration cannot run a host revision through another hard link", async () => {
  const { runtime, dir, mount, shell } = await setup()
  writeFileSync(join(dir, "tool"), "marker", executable)
  linkSync(join(dir, "tool"), join(dir, "other"))
  // Hold the clock and both file times still across the same-size host rewrite.
  const calls = hostCallsWith(({ base }) => {
    const time = base.now()
    const stamp = { mtimeNs: time, ctimeNs: time }
    return {
      now: () => time,
      fstat: async (handle) => ({ ...(await base.fstat(handle)), ...stamp }),
      lstat: async (dir, name) => ({ ...(await base.lstat(dir, name)), ...stamp }),
    }
  })
  await mount({ calls })
  const root = await shell()
  const adapter = "direct"
  runtime.registerAdapter(adapter, (context) => {
    context.started()
    context.exit(7)
    return { terminate() {} }
  })
  const unregister = runtime.registerProgram(tool, { adapter, source: preview1CommandBytes() })
  const access = await root.access(tool)
  writeFileSync(join(dir, "tool"), "edited")
  expect(await root.exec(inHost("other"), ["other"])).toMatchObject({
    kind: "start-failed",
    error: "EACCES",
  })
  expect(access).toBe(-EACCES)
  unregister()
})

const LAUNCHES = 4
const PAST_RACY_WINDOW_NS = 10_000_000_000n

/** Hold full reads after the driver has acquired each lease and read its prefix. */
function holdExecutableReads() {
  const leases: VfsExecutableLease[] = []
  const reads: VfsExecutableLease[] = []
  const gate = Promise.withResolvers<void>()
  const read = async (lease: VfsExecutableLease, maxBytes: number) => {
    reads.push(lease)
    await gate.promise
    return lease.readAll(maxBytes)
  }
  class Engine extends VfsEngine {
    override async acquireExecutableLease(
      ...args: Parameters<VfsEngine["acquireExecutableLease"]>
    ) {
      const lease = await super.acquireExecutableLease(...args)
      if (!lease) return undefined
      leases.push(lease)
      return { ...lease, readAll: (maxBytes: number) => read(lease, maxBytes) }
    }
  }
  return { Engine, leases, reads, release: gate.resolve }
}

/** Count only diagnostics emitted during this launch group, without clearing other tests' entries. */
function newMeasures(name: string) {
  const before = performance.getEntriesByName(name).length
  return () => performance.getEntriesByName(name).slice(before)
}

hostTest(
  "concurrent host executables share a full read while their revision is too new to reuse",
  async () => {
    const { Engine, leases, reads, release } = holdExecutableReads()
    const { runtime, dir, mount, shell } = await setup(Engine)
    const path = join(dir, "tool")
    // Distinct bytes keep the realm's content cache cold even on a repeated test run.
    const greeting = crypto.randomUUID() + "\n"
    const bytes = greetingWasm(greeting, { fixedMemory: true })
    writeFileSync(path, bytes, executable)
    let now = statSync(path, { bigint: true }).ctimeNs
    const unmount = await mount({ calls: hostCallsWith(() => ({ now: () => now })) })
    cleanup.push(release)
    const roots = []
    for (let i = 0; i < LAUNCHES; i++) roots.push(await shell())

    const cache = newMeasures("waffle:program:cache")
    const digests = newMeasures("waffle:program:digest")
    const compiles = newMeasures("waffle:program:compile")
    const joins = () =>
      cache().filter(
        (entry) => entry instanceof PerformanceMeasure && entry.detail.result === "join",
      )
    const launches = roots.map(async (root) => {
      const child = await root.spawn(tool, [tool])
      return { pid: child.pid, exit: await child.exit, output: root.output.splice(0).join("") }
    })
    const settled = Promise.allSettled(launches)
    try {
      await untilObserved(
        async () => joins().length === LAUNCHES - 1,
        "host executable joins",
        CHILD_LIMIT_MS,
      )
      expect(leases).toHaveLength(LAUNCHES)
      expect(new Set(leases).size).toBe(LAUNCHES)
      for (const lease of leases) {
        expect(lease).toMatchObject({ hostMount: true, reusable: false, prefix: bytes })
      }
      for (const join of joins()) {
        expect(join).toMatchObject({
          detail: { activeEntries: 1, activeSourceBytes: bytes.length },
        })
      }
      expect(reads).toHaveLength(1)
    } finally {
      release()
      await settled
    }

    const results = await Promise.all(launches)
    expect(new Set(results.map((result) => result.pid)).size).toBe(LAUNCHES)
    for (const result of results) {
      expect(result).toMatchObject({ exit: { kind: "exited", code: 0 }, output: greeting })
    }
    expect(reads).toHaveLength(1)
    expect(digests()).toHaveLength(1)
    expect(compiles()).toHaveLength(1)

    // A new capture must read again. On a clean-ctime filesystem the first stable
    // capture can populate the revision index, so only the next one skips the read.
    const root = roots[0]!
    const run = async (reusable: boolean) => {
      const before = leases.length
      expect(await root.exec(tool, [tool])).toMatchObject({ kind: "exited", code: 0 })
      expect(root.output.splice(0).join("")).toBe(greeting)
      expect(leases).toHaveLength(before + 1)
      expect(leases[before]!.reusable !== false).toBe(reusable)
    }
    await run(false)
    expect(reads).toHaveLength(2)
    if (hasCleanCtime(statfsSync(path, { bigint: true }).type)) {
      now += PAST_RACY_WINDOW_NS
      await run(true)
      expect(reads).toHaveLength(3)
      await run(true)
      expect(reads).toHaveLength(3)
    }
    expect(new Set(leases.map((lease) => lease.fileIdentity)).size).toBe(1)
    expect(new Set(leases.map((lease) => lease.contentVersion)).size).toBe(1)
    expect(digests()).toHaveLength(reads.length)
    expect(compiles()).toHaveLength(1)
    await runtime.filesystem.drain()
    await unmount()
  },
  SUBPROCESS_TEST_MS,
)
