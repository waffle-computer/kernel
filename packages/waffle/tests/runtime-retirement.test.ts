import { afterEach, expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import { FilesystemStartupStopError, runtimeKernelWorker } from "../browser/shared-fs.js"
import { createRuntime, runtimeAvailability, RuntimeAvailabilityState } from "../index.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { pageSharedMemoryLedger } from "../memory/reservations.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const { cleanup, releases, withBrowserStorage, memoryRuntime } = catalogMountHarness(afterEach)
// Control buffers may wait for garbage collection after the owner releases them.
function activeCharges() {
  const { reservedBytes, awaitingReleaseBytes } = pageSharedMemoryLedger(
    defaultSharedMemoryPlatform,
  ).snapshot()
  return reservedBytes - awaitingReleaseBytes
}

function held() {
  const owner = runtimeAvailability()
  if (owner.state !== RuntimeAvailabilityState.Held) throw new Error("Expected a live page owner")
  return owner
}

test("a previous stop error thrown by application code cannot retain a new claim", async () => {
  const failure = new FilesystemStartupStopError(
    new Error("prior startup"),
    new Error("prior stop"),
  )
  expect(() =>
    createRuntime({
      get filesystem(): never {
        throw failure
      },
    }),
  ).toThrow(failure)
  expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
  await memoryRuntime().filesystem.ready()
})

test("a failed kernel factory keeps the page until the staged I/O Worker exits", async () => {
  withBrowserStorage()
  const io = new TestOpfsWorker()
  io.delayExit = true
  releases.push(() => io.exit())
  const failure = new Error("kernel factory failed")
  expect(() =>
    createRuntime({
      filesystem: { storage: "opfs" },
      workers: {
        fs: () => {
          throw failure
        },
        opfsIo: () => io.asWorker(),
      },
    }),
  ).toThrow(failure)
  expect(io.terminated).toBe(true)
  expect(() => memoryRuntime()).toThrow(/live page runtime/)
  const owner = held()
  io.exit()
  await owner.released()
  expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
})

test("construction with no instance waits for I/O before kernel stop and refunds its charges", async () => {
  withBrowserStorage()
  const before = activeCharges()
  const io = new TestOpfsWorker()
  io.delayExit = true
  releases.push(() => io.exit())
  let stops = 0
  const Kernel = kernelWorkerClass({ onStop: () => stops++ })
  const failure = new Error("opening observer failed")
  let thrown: unknown
  try {
    createRuntime({
      filesystem: { storage: "opfs" },
      workers: {
        fs: runtimeKernelWorker(() => new Kernel() as unknown as Worker),
        opfsIo: () => io.asWorker(),
      },
      onStartupStage: () => {
        throw failure
      },
    })
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(FilesystemStartupStopError)
  expect((thrown as Error).cause).toBe(failure)
  expect(io.terminated).toBe(true)
  expect(stops).toBe(0)
  expect(activeCharges()).toBeGreaterThan(before)
  const owner = held()
  io.exit()
  await owner.changed(new AbortController().signal)
  expect(stops).toBe(1)
  expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
  expect(activeCharges()).toBe(before)
})

test("a settled stop failure is unavailable until the owner itself retries successfully", async () => {
  const failure = new Error("stop refused")
  let stops = 0
  const Kernel = kernelWorkerClass({
    onStop() {
      if (++stops === 1) throw failure
    },
  })
  const before = activeCharges()
  const runtime = createRuntime({
    workers: { fs: runtimeKernelWorker(() => new Kernel() as unknown as Worker) },
  })
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const owner = held()
  let released = false
  const release = owner.released().then(() => {
    released = true
  })
  const changed = owner.changed(new AbortController().signal)
  expect(await rejection(runtime.dispose())).toBe(failure)
  await changed
  const retained = runtimeAvailability()
  expect(retained.state).toBe(RuntimeAvailabilityState.Unavailable)
  if (retained.state !== RuntimeAvailabilityState.Unavailable) throw new Error("Expected retention")
  expect(retained.error).toBe(failure)
  expect(activeCharges()).toBeGreaterThan(before)
  expect(released).toBe(false)
  expect(() => memoryRuntime()).toThrow(/live page runtime/)
  expect(stops).toBe(1)
  await runtime.dispose()
  await Promise.all([release, retained.released()])
  expect(stops).toBe(2)
  expect(activeCharges()).toBe(before)
  const next = memoryRuntime()
  await next.filesystem.ready()
  await owner.changed(new AbortController().signal)
  await owner.released()
  expect(held()).not.toBe(owner)
  expect(() => memoryRuntime()).toThrow(/live page runtime/)
})

test("cancelling a wait detaches it without withdrawing another listener", async () => {
  const runtime = memoryRuntime()
  await runtime.filesystem.ready()
  const owner = held()
  expect(Object.isFrozen(owner)).toBe(true)
  const active = new AbortController()
  const cancelled = new AbortController()
  const changed = owner.changed(active.signal)
  const released = owner.released(active.signal)
  const reason = new Error("no longer eligible")
  const withdrawn = rejection(owner.changed(cancelled.signal))
  const abandoned = rejection(owner.released(cancelled.signal))
  cancelled.abort(reason)
  expect(await withdrawn).toBe(reason)
  expect(await abandoned).toBe(reason)
  expect(await rejection(owner.changed(cancelled.signal))).toBe(reason)
  expect(getEventListeners(cancelled.signal, "abort")).toHaveLength(0)
  expect(getEventListeners(active.signal, "abort")).toHaveLength(2)
  expect(runtimeAvailability().state).toBe(RuntimeAvailabilityState.Held)
  await runtime.dispose()
  await Promise.all([changed, released])
  expect(getEventListeners(active.signal, "abort")).toHaveLength(0)
})

test("a separately loaded bundle sees the same claim, but never owns its release", async () => {
  const prepared: typeof import("../index.js") = await import(
    new URL("../dist/index.js", import.meta.url).href
  )
  expect(prepared.createRuntime).not.toBe(createRuntime)
  const runtime = memoryRuntime()
  await runtime.filesystem.ready()
  const owner = prepared.runtimeAvailability()
  if (owner.state !== RuntimeAvailabilityState.Held) throw new Error("Missing shared page owner")
  expect(Object.keys(owner).toSorted()).toEqual(["changed", "released", "state"])
  expect(() => prepared.createRuntime()).toThrow(/live page runtime/)
  const changed = owner.changed(new AbortController().signal)
  await runtime.dispose()
  await changed
  expect(prepared.runtimeAvailability().state).toBe(RuntimeAvailabilityState.Free)
  const successor = memoryRuntime()
  await successor.filesystem.ready()
  await owner.released()
  expect(held()).not.toBe(owner)
  expect(() => memoryRuntime()).toThrow(/live page runtime/)
})

// Node takes the Web Lock path under the fixture's navigator. Bun uses trusted close events.
test.each(["suspend", "stop"])(
  "live I/O controls kernel retirement and page charges on %s",
  async (mode) => {
    const built = await Bun.build({
      entrypoints: [`${import.meta.dir}/fixtures/runtime-anchor-loss.ts`],
      target: "node",
    })
    const child = Bun.spawn(["node", "--input-type=module", "-", mode], {
      stdin: built.outputs[0]!,
      stdout: "ignore",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    })
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
  },
  40_000,
)
