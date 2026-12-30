/** How a runtime starts: its stages, who waits for it, and what ends it before it is there. */
import { inTypeScript } from "../../../../../kernel/page/own/page-in-typescript.ts"
import { tryCreateHost } from "../../../processes.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { getEventListeners } from "node:events"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import type { PageView } from "../../../../../kernel/page/api/life/parking.ts"
import {
  Fate,
  hearOfVolume,
  type VolumeNews,
} from "../../../../../kernel/page/api/life/volume-news.ts"
import {
  createRuntime,
  runtimeAvailability,
  startWith,
} from "../../../../../kernel/page/api/start.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { SharedMemoryAdmissionError } from "../../../../../memory/reservations.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { OwnerLossReason } from "../../../../../vfs/runtime-error.ts"
import { makeRuntime } from "../fake-worker.ts"
import { startLater as begunLater } from "../start-later.ts"
import { DISK_OWNER, PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { Durable, Head } from "../../../../../kernel/tables/store.ts"
import { loseDisk } from "../../../core.ts"
import { isInRust } from "../../../core/files.ts"
import { BROKEN, noteBroken } from "../../broken-note.ts"
import { PlayedWorker } from "../../played.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const NO_PROCESS = "no room for the page's process"

const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end().catch(() => {})
})
const reasonOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )
function make(options?: RuntimeOptions): ReturnType<typeof makeRuntime> {
  const made = makeRuntime({}, options)
  ends.push(() => made.runtime.dispose())
  return made
}
/** Whoever has to start the system gives that up when nobody waits for it any more. */
function startLater(options: RuntimeOptions = {}) {
  const { runtime, life, resolve, reject } = begunLater(options)
  ends.push(() => runtime.dispose())
  const signal = life?.signal
  signal?.addEventListener("abort", () => reject(signal.reason))
  return { runtime, life: life!, resolve, reject }
}

/** The page starts these for programs. */
function playedWorkers() {
  const made: PlayedWorker[] = []
  const program = (): Worker => {
    const worker = new PlayedWorker()
    made.push(worker)
    return worker as unknown as Worker
  }
  return { workers: { program }, made }
}

test("files in memory open and are ready, and that is told before the first call is answered", async () => {
  const stages: unknown[] = []
  const { runtime } = make({ onStartupStage: (stage) => stages.push(stage) })
  expect(stages).toEqual(["opening"])
  await runtime.filesystem.ready()
  expect(stages).toEqual(["opening", "ready"])
})
test("a page that can't share memory is told so each time, with nothing started and the page still free", async () => {
  let starts = 0
  const start = (): Promise<Machine> => {
    starts++
    return Promise.resolve(machineOf())
  }
  const tryIt = (hasSharedMemory: boolean) => createRuntime({}, start, undefined, hasSharedMemory)
  const refusal = "Page runtime requires SharedArrayBuffer and cross-origin isolation"
  expect(() => tryIt(false)).toThrow(refusal)
  expect(() => tryIt(false)).toThrow(refusal)
  expect(starts).toBe(0)
  expect(runtimeAvailability().state).toBe("free")
  const runtime = tryIt(true)
  ends.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  expect(starts).toBe(1)
})
test("a start that fails says why, to each call and as its last stage", async () => {
  const stages: unknown[][] = []
  const { runtime, life, reject } = startLater({ onStartupStage: (...all) => stages.push(all) })
  life.tellStage("lock-waiting")
  const reason = new Error("no room")
  reject(reason)
  expect(await reasonOf(runtime.filesystem.ready())).toBe(reason)
  expect(await reasonOf(runtime.filesystem.readFile("/x"))).toBe(reason)
  life.tellStage("ready")
  expect(stages).toEqual([
    ["opening", undefined],
    ["lock-waiting", undefined],
    ["failed", reason],
  ])
  // The page knows about it, so the end has nothing to tell.
  await runtime.dispose()
  expect(runtimeAvailability().state).toBe("free")
})
test("other tabs can know a runtime with a volume by its name, and that is told before it asks for the volume", () => {
  const told: VolumeNews[] = []
  const stop = hearOfVolume((news) => told.push(news))
  const { life } = startLater({ filesystem: { storage: "opfs", name: "notes" } })
  stop()
  expect(life.name).not.toBe("")
  expect(told).toEqual([{ fate: Fate.Starting, life: life.name }])
})
test("a runtime without a volume tells nobody of one", () => {
  const told: VolumeNews[] = []
  const stop = hearOfVolume((news) => told.push(news))
  startLater()
  stop()
  expect(told).toEqual([])
})
/** One that has no process left for the page. */
function crowdedMachine(stop: Machine["stop"]): Machine {
  const machine = machineOf(stop)
  while ((machine.core ? machine.core.newProcess() : tryCreateHost(inTypeScript(machine.kernel), PAGE_OWNER)) >= 0);
  return machine
}
test("a start that fails half way ends what it had started, once", async () => {
  let stops = 0
  const { runtime, resolve } = startLater()
  resolve(
    crowdedMachine(async () => {
      stops++
      return true
    }),
  )
  expect(String(await reasonOf(runtime.filesystem.ready()))).toContain(NO_PROCESS)
  await runtime.dispose()
  expect(stops).toBe(1)
})
test.each([1, 2])(
  "it says why, although its end failed too, and that is tried once more: %p times wrong",
  async (failures) => {
    const stuck = new Error("a Worker did not stop")
    let stops = 0
    const { runtime, resolve } = startLater()
    resolve(
      crowdedMachine(async () => {
        if (++stops <= failures) throw stuck
        return true
      }),
    )
    expect(String(await reasonOf(runtime.filesystem.ready()))).toContain(NO_PROCESS)
    expect(await reasonOf(runtime.dispose())).toBe(failures === 1 ? undefined : stuck)
    expect(stops).toBe(2)
    expect(runtimeAvailability().state).toBe("free")
  },
)
test("an observer that throws stops no start", async () => {
  const report = spyOn(globalThis, "reportError").mockImplementation(() => {})
  const { runtime } = make({
    onStartupStage: () => {
      throw new Error("mine")
    },
  })
  await runtime.filesystem.ready()
  await Bun.sleep(0)
  expect(report.mock.calls.map(String)).toEqual(["Error: mine", "Error: mine"])
  report.mockRestore()
})
test("whoever stops waiting for the files gets their own reason, and the start goes on", async () => {
  const { runtime, resolve } = startLater()
  const stop = new AbortController()
  const waiting = reasonOf(runtime.filesystem.ready(stop.signal))
  const reason = new Error("closed the window")
  stop.abort(reason)
  expect(await waiting).toBe(reason)
  expect(await reasonOf(runtime.filesystem.ready(stop.signal))).toBe(reason)
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0)
  resolve(machineOf())
  const patient = new AbortController()
  await runtime.filesystem.ready(patient.signal)
  expect(getEventListeners(patient.signal, "abort")).toHaveLength(0)
})
test("the page's signal ends a start with its own reason, and nothing after it", async () => {
  const stop = new AbortController()
  const { runtime } = startLater({ workspaceOwnership: { signal: stop.signal } })
  const reason = new Error("not now")
  stop.abort(reason)
  expect(await reasonOf(runtime.filesystem.ready())).toBe(reason)
  await runtime.dispose()
  const second = new AbortController()
  const { runtime: next } = make({ workspaceOwnership: { signal: second.signal } })
  await next.filesystem.ready()
  expect(getEventListeners(second.signal, "abort")).toHaveLength(0)
  second.abort(reason)
  await next.filesystem.writeFile("/tmp/x", "still here")
})
test("a start with a signal that is over already begins nothing that lasts", async () => {
  const reason = new Error("too late")
  const { runtime, life } = startLater({
    workspaceOwnership: { signal: AbortSignal.abort(reason) },
  })
  expect(life).toBeUndefined()
  expect(await reasonOf(runtime.filesystem.ready())).toBe(reason)
})
test("the end of a runtime ends its start, and tells no more stages", async () => {
  const stages: unknown[] = []
  const { runtime } = startLater({ onStartupStage: (stage) => stages.push(stage) })
  const waiting = reasonOf(runtime.filesystem.ready())
  await runtime.dispose()
  expect(String(await waiting)).toBe("Error: Runtime is disposed")
  expect(stages).toEqual(["opening"])
  expect(String(await reasonOf(runtime.filesystem.ready()))).toBe("Error: Runtime is disposed")
})
test("a loss of the volume is told once, and before the start that it ends is rejected", async () => {
  const { runtime, life, reject } = startLater()
  const order: unknown[] = []
  runtime.filesystem.onOwnershipLost = ({ reason }) => order.push(reason)
  const waiting = runtime.filesystem.ready().catch(() => order.push("rejected"))
  expect(runtime.filesystem.ownershipLost).toBe(false)
  life.ownership.lose({ reason: OwnerLossReason.StorageLost, message: "cleared" })
  life.ownership.lose({ reason: OwnerLossReason.Fault, message: "and then this" })
  reject(new Error("cleared"))
  await waiting
  expect(order).toEqual(["storage-lost", "rejected"])
  expect(runtime.filesystem.ownershipLost).toBe(true)
})
test.skipIf(!isInRust())(
  "a disk Worker that ends in a start because a table is broken loses no volume, and the start says which table it is",
  async () => {
    const stages: unknown[] = []
    const { runtime, resolve } = startLater({ onStartupStage: (...all) => stages.push(all) })
    const losses: unknown[] = []
    runtime.filesystem.onOwnershipLost = (loss) => losses.push(loss)
    const machine = machineOf()
    const { files, kernel } = machine
    files.w[Head.DURABLE] = Durable.DISK
    noteBroken(kernel)
    loseDisk(files.w, kernel.at, DISK_OWNER + 1)
    resolve(machine)
    const reason = await reasonOf(runtime.filesystem.ready())
    expect(String(reason)).toBe(`Error: ${BROKEN}`)
    expect({ losses, isLost: runtime.filesystem.ownershipLost }).toEqual({
      losses: [],
      isLost: false,
    })
    expect(stages.at(-1)).toEqual(["failed", reason])
  },
)
test("a runtime tells its time zone and its machine id at once", () => {
  const machineId = "0123456789abcdef0123456789abcdef"
  const { runtime } = startLater({ timezone: "Asia/Tokyo", filesystem: { machineId } })
  expect(runtime.filesystem).toMatchObject({ timezone: "Asia/Tokyo", machineId })
})

test("the memory that the page may have is what it says", () => {
  const sharedMemory = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(1000),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const { life } = startLater({ sharedMemory })
  expect(() => life.memory.add(1001)).toThrow(SharedMemoryAdmissionError)
})
test("wrong words about it throw, and nothing has begun", () => {
  const stages: string[] = []
  let listening = 0
  const view: PageView = {
    isHidden: () => false,
    isStoppedWhenHidden: () => false,
    listen: () => {
      listening++
      return () => void listening--
    },
  }
  const { signal } = new AbortController()
  const wrong: Record<string, unknown> = {
    filesystem: { storage: "opfs" },
    workspaceOwnership: { signal },
    onStartupStage: (stage: string) => stages.push(stage),
    sharedMemory: {},
  }
  expect(() => createRuntime(wrong, () => Promise.resolve(machineOf()), view)).toThrow(/memory/i)
  expect(listening).toBe(0)
  expect(getEventListeners(signal, "abort")).toHaveLength(0)
  expect(stages).toEqual([])
  expect(runtimeAvailability().state).toBe("free")
})
test("a server that never sends what starts the Workers ends the start, and names who has asked for it", async () => {
  const { workers, made } = playedWorkers()
  const runtime = createRuntime(
    { workers },
    startWith(() => new Promise(() => {}), { limitMs: 40 }),
  )
  ends.push(() => runtime.dispose())
  expect(await reasonOf(runtime.filesystem.ready())).toMatchObject({
    name: "RuntimeFileError",
    url: new URL("../../../../../kernel/page/api/start.ts", import.meta.url).href,
    reason: "unreachable",
    cause: { message: "nothing came from the server for 0.04 s" },
  })
  expect(made.map(({ isEnded }) => isEnded)).toEqual([true])
})
test("a runtime ends while its page still loads what starts the Workers, and that starts nothing then", async () => {
  const loading = Promise.withResolvers<Awaited<ReturnType<Parameters<typeof startWith>[0]>>>()
  const { workers, made } = playedWorkers()
  const runtime = createRuntime(
    { workers },
    startWith(() => loading.promise),
  )
  const waiting = reasonOf(runtime.filesystem.ready())
  await runtime.dispose()
  expect(String(await waiting)).toBe("Error: Runtime is disposed")
  let starts = 0
  loading.resolve({
    startMachine: async () => {
      starts++
      return machineOf()
    },
  })
  await Bun.sleep(1)
  expect(starts).toBe(0)
  expect(made.map(({ isEnded }) => isEnded)).toEqual([true])
})
test("a start whose script can't be loaded says so, and the Workers end", async () => {
  const { workers, made } = playedWorkers()
  const offline = new Error("no such file")
  const runtime = createRuntime(
    { workers },
    startWith(() => Promise.reject(offline)),
  )
  ends.push(() => runtime.dispose())
  const reason = await reasonOf(runtime.filesystem.ready())
  expect(reason).toMatchObject({ name: "RuntimeFileError", cause: offline })
  expect(made.map(({ isEnded }) => isEnded)).toEqual([true])
})
