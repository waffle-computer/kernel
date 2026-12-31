/** Real page startup and shutdown. The browser supplies the Worker and releases its lifetime lock. */
import { expect, spyOn, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { Bell } from "../../../kernel/lane/layout.ts"
import { System } from "../../../kernel/page/system.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import {
  G,
  HOME,
  LANES,
  MOST_PROCS,
  NO_BIRTH,
  NONE,
  P,
  PAGE_OWNER,
  ProcState,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { BrokenTable, type CoreModules, Files, Kernel, PageInRust, RustCore } from "../core.ts"
import { Core, buildOf, coreNamed } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { sourceOf } from "../core/source.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { BROKEN, noteBroken } from "./broken-note.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"

const selected = coreNamed(process.env.LAB_CORE)
class CheckedPage extends PageInRust {
  constructor(kernel: TableOwner, modules: CoreModules, report: (error: unknown) => void) {
    super(kernel, modules, report, () => new CheckedCore(modules, kernel))
  }
}

function choice() {
  if (selected === Core.TYPESCRIPT) return {}
  const source = sourceOf(buildOf(selected, coreFile))
  const page = selected === Core.RUST ? PageInRust : CheckedPage
  return { core: { ...source, PageInRust: page } }
}

async function start() {
  const locks = new PlayedLocks()
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const counted = new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform))
  const workers: PlayedWorker[] = []
  const errors: unknown[] = []
  const broken: Error[] = []
  const system = await System.boot({
    ...choice(),
    workers: 1,
    locks,
    counted,
    firstPrograms: async () => ({
      rows: [],
      image: { entries: [], bytes: new SharedArrayBuffer(0) },
    }),
    makeWorker() {
      const worker = new PlayedWorker()
      workers.push(worker)
      queueMicrotask(() => worker.onmessage?.({ data: { ready: true } }))
      return worker as unknown as Worker
    },
    onError: (error) => errors.push(error),
    onBroken: (error) => broken.push(error),
  })
  return { system, workers, locks, ledger, errors, broken }
}

async function released({
  workers,
  locks,
  ledger,
}: Awaited<ReturnType<typeof start>>): Promise<void> {
  while (ledger.snapshot().reservedBytes || locks.held.size) await Bun.sleep(1)
  expect(workers.every((worker) => worker.isEnded)).toBe(true)
  expect(ledger.snapshot().reservedBytes).toBe(0)
}

test("the page and lane have distinct owners and only the selected kernel receives calls", async () => {
  const run = await start()
  const { system, ledger } = run
  const { kernel, files, core, bell } = system
  try {
    expect(ledger.snapshot().reservedBytes).toBeGreaterThan(0)
    expect(kernel.worker).toBe(PAGE_OWNER)
    expect(kernel.mutex.mayPark).toBe(false)
    expect(bell.worker).toBe(LANES)
    expect(bell.worker).not.toBe(kernel.worker)
    if (selected === Core.TYPESCRIPT) {
      expect(kernel).toBeInstanceOf(Kernel)
      expect(files).toBeInstanceOf(Files)
      expect(system.watches).toBeDefined()
      expect(core).toBeUndefined()
    } else {
      expect(kernel).toBeInstanceOf(PageInRust.Owner)
      expect(kernel).not.toBeInstanceOf(Kernel)
      expect(files).not.toBeInstanceOf(Files)
      expect(system.watches).toBeUndefined()
      expect(files.inRust).toBe(core!.files)
      expect(kernel.pageCore).toBe(core)
      expect(core!.kernel).toBe(kernel)
      expect(core!.needed instanceof CheckedCore).toBe(selected !== Core.RUST)
    }
    const wake = WORKER_BASE + LANES * W.WORDS + W.Wake
    const before = kernel.words[wake]!
    const rings = bell.words[Bell.Rings]!
    kernel.wakeWorker(LANES)
    expect(kernel.words[wake]).toBe(before + 1)
    expect(bell.words[Bell.Rings]).toBe(rings + 1)
  } finally {
    expect(await system.stop()).toBe(true)
    await released(run)
  }
  expect(run.errors).toEqual([])
})

test("a lost lock holder is recovered once before the same Worker number starts again", async () => {
  const run = await start()
  const { system, workers } = run
  const { kernel, memory, at } = system
  const recovery = spyOn(kernel, "recover")
  try {
    const original = new TableOwner(memory, at, HOME)
    const stamp = kernel.words[WORKER_BASE + HOME * W.WORDS + W.Birth]!
    expect(stamp).not.toBe(NO_BIRTH)
    expect(original.isAllowed(stamp)).toBe(true)
    const before = kernel.words[G.Blocks]!
    const lost = new LockKeeper(kernel, HOME)
    lost.take()
    lost.cutOff(G.Blocks, before + 1)
    expect(kernel.words[G.Blocks]).toBe(before + 1)
    const burial = await system.kill(HOME, false)
    expect(burial).toMatchObject({ held: true, undone: 1 })
    expect(kernel.words[G.Blocks]).toBe(before)
    expect(kernel.mutex.holder).toBe(0)
    expect(original.isAllowed(stamp)).toBe(false)
    expect(() => original.heed()).toThrow(Condemned)
    await system.start(HOME)
    workers[0]!.vanish()
    const next = new TableOwner(memory, at, HOME)
    const birth = kernel.words[WORKER_BASE + HOME * W.WORDS + W.Birth]!
    expect(birth).not.toBe(stamp)
    expect(birth).not.toBe(NO_BIRTH)
    expect(next.isAllowed(birth)).toBe(true)
    next.awaitLock()
    expect(recovery).toHaveBeenCalledTimes(1)
    expect(workers).toHaveLength(2)
    expect(workers[1]!.isEnded).toBe(false)
  } finally {
    recovery.mockRestore()
    await system.stop()
    await released(run)
  }
  expect(run.errors).toEqual([])
})

/** A change of the page was cut off, and so was its undo. Nothing has given the lock back yet. */
function leavesLock(kernel: System["kernel"]): () => void {
  const before = kernel.words[G.Blocks]!
  const cut = new LockKeeper(kernel, PAGE_OWNER)
  cut.take()
  cut.cutOff(G.Blocks, before + 1)
  expect(kernel.mutex.held()).toBe(true)
  return () => {
    expect(kernel.mutex.holder).toBe(0)
    expect(kernel.words[G.Blocks]).toBe(before)
  }
}
// In TypeScript the page's next change takes its own lock again and puts back what was cut off.
test.skipIf(selected === Core.TYPESCRIPT).each([
  ["ends one that lives", true],
  ["buries one that has ended by itself", false],
])(
  "a page that still has the lock from a call that was cut off %s, and its programs with it",
  async (_, mark) => {
    const run = await start()
    const { system, workers } = run
    const { kernel, core, memory, at } = system
    try {
      const { modules } = core!.needed
      const Implementation = selected === Core.RUST ? RustCore : CheckedCore
      const host = new Implementation(modules, new TableOwner(memory, at, HOME))
      host.beReady()
      const slot = host.createHost()
      expect(kernel.proc(slot, P.State)).toBe(ProcState.Running)
      const isWhole = leavesLock(kernel)
      if (!mark) workers[0]!.vanish()
      await system.kill(HOME, mark)
      isWhole()
      expect(kernel.proc(slot, P.State)).not.toBe(ProcState.Running)
      // Its number is free again too.
      await system.start(HOME)
      expect(workers).toHaveLength(2)
    } finally {
      await system.stop()
      await released(run)
    }
    expect(run.errors).toEqual([])
  },
)
test.skipIf(selected === Core.TYPESCRIPT)(
  "a page that still has the lock from a call that was cut off starts a Worker and wakes a process",
  async () => {
    const run = await start()
    const { system } = run
    const { kernel } = system
    try {
      const slot = kernel.pageCore instanceof PageInRust ? kernel.pageCore.newProcess() : NONE
      expect(slot).toBeGreaterThanOrEqual(0)
      const wakes = kernel.proc(slot, P.Wake)
      leavesLock(kernel)
      kernel.wakeProcess(slot)
      expect(kernel.proc(slot, P.Wake)).not.toBe(wakes)
      await system.start(HOME + 1)
      expect(run.workers).toHaveLength(2)
    } finally {
      await system.stop()
      await released(run)
    }
    expect(run.errors).toEqual([])
  },
)

test("a broken table with no wake ends the page and reports the same error once", async () => {
  const run = await start()
  const { system, broken, errors } = run
  try {
    noteBroken(system.kernel)
    while (!broken.length) await Bun.sleep(1)
    expect(system.kernel.broken.found()).toBe(broken[0])
    expect(broken[0]).toBeInstanceOf(BrokenTable)
    expect(broken[0]?.message).toBe(BROKEN)
    expect(errors).toEqual(broken)
    expect(broken).toHaveLength(1)
    expect(await system.stop()).toBe(false)
    expect(system.isCutShort).toBe(true)
  } finally {
    await system.stop()
    await released(run)
  }
})

test.skipIf(selected === Core.TYPESCRIPT)(
  "retiring an idle Worker depends on the Rust decision and changes its state",
  async () => {
    const run = await start()
    const { kernel, core, memory, at } = run.system
    const rust = core!.needed
    const retire = spyOn(rust, "endResting")
    try {
      const worker = new TableOwner(memory, at, HOME)
      const Implementation = selected === Core.RUST ? RustCore : CheckedCore
      const host = new Implementation(rust.modules, worker)
      host.beReady()
      const stamp = kernel.restingSince(HOME)
      expect(stamp).not.toBe(NONE)
      const slot = host.createHost()
      expect(slot).toBeGreaterThanOrEqual(0)
      expect(kernel.retire(HOME, stamp)).toBe(false)
      expect(host.end(slot, 0)).toBe(false)
      expect(kernel.retire(HOME, stamp + 1)).toBe(false)
      expect(kernel.retire(HOME, stamp)).toBe(true)
      expect(kernel.words[WORKER_BASE + HOME * W.WORDS + W.State]).toBe(WorkerState.Dead)
      expect(retire.mock.calls).toEqual([
        [HOME, stamp],
        [HOME, stamp + 1],
        [HOME, stamp],
      ])
    } finally {
      retire.mockRestore()
      await run.system.stop()
      await released(run)
    }
  },
)

test.skipIf(selected === Core.TYPESCRIPT)(
  "a page that fails during a disk open keeps the charge until the Worker drops its tables",
  async () => {
    const { core } = choice()
    if (!core) throw new Error("no core selected")
    const url = "https://example.test/runtime/kernel.wasm"
    const failure = new WebAssembly.LinkError("incompatible kernel")
    const locks = new PlayedLocks()
    const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
    const counted = new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform))
    const disk = new PlayedWorker()
    const dropped = Promise.withResolvers<void>()
    const failures: unknown[] = []
    const messages = spyOn(disk, "postMessage").mockImplementation((message) => {
      if (typeof message === "object" && message && "drop" in message) dropped.resolve()
    })
    class WrongBuild extends PageInRust {
      constructor(kernel: TableOwner, modules: CoreModules, report: (error: unknown) => void) {
        super(kernel, modules, report, () => {
          throw failure
        })
      }
    }
    try {
      const opening = System.boot({
        core: {
          ...core,
          addressOf: () => url,
          getModule: () => core.getModule(CORE_FILE),
          PageInRust: WrongBuild,
        },
        firstPrograms: async () => ({
          rows: [],
          image: { entries: [], bytes: new SharedArrayBuffer(0) },
        }),
        workers: 1,
        volume: "wrong-build",
        locks,
        counted,
        makeWorker: () => disk as unknown as Worker,
        onError: (error) => failures.push(error),
      })
      await expect(opening).rejects.toBeInstanceOf(RuntimeFileError)
      await expect(opening).rejects.toMatchObject({
        cause: failure,
        reason: RuntimeFileFailure.OTHER_VERSION,
        url,
      })
      await dropped.promise
      expect(messages).toHaveBeenCalledTimes(2)
      expect(ledger.snapshot().reservedBytes).toBeGreaterThan(0)
      disk.onmessage?.({ data: { dropped: true } })
      while (ledger.snapshot().reservedBytes || locks.held.size) await Bun.sleep(1)
      expect(disk.isEnded).toBe(true)
      expect(failures).toEqual([])
    } finally {
      messages.mockRestore()
      disk.terminate()
    }
  },
)

test("a negative slot cannot end the page process with the same low bits", async () => {
  const run = await start()
  const { kernel } = run.system
  try {
    const slot =
      kernel instanceof Kernel ? kernel.createHost(kernel.worker) : kernel.page.newProcess()
    expect(slot).toBeGreaterThanOrEqual(0)
    const pid = kernel.proc(slot, P.Pid)
    expect(kernel.proc(slot, P.State)).toBe(ProcState.Running)
    let refusal: unknown
    try {
      kernel.end(slot - MOST_PROCS, 0)
    } catch (error) {
      refusal = error
    }
    expect(kernel.proc(slot, P.State)).toBe(ProcState.Running)
    expect(kernel.proc(slot, P.Pid)).toBe(pid)
    expect(refusal).toBeInstanceOf(RangeError)
    kernel.end(slot, 0)
    expect(kernel.proc(slot, P.State)).toBe(ProcState.Free)
  } finally {
    await run.system.stop()
    await released(run)
  }
  expect(run.errors).toEqual([])
})
