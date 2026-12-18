import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "bun:test"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import {
  parkLaneStopAck,
  parkLaneWaitCells,
  readWaitRegistration,
} from "../../packages/waffle/core/control/park-lane.ts"
import { inspectThreadSource } from "../../packages/waffle/memory/declarations.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../shared-memory-limits.ts"
import { PAGE_BYTES } from "../../packages/waffle/memory/wasm-pages.ts"
import type { SharedGuestSnapshot } from "../../packages/waffle/memory/reservations.ts"
import {
  MAX_PROCESS_THREADS,
  onlineCpuCount,
} from "../../packages/waffle/core/control/thread-limits.ts"
import { JOB_STOP_ACK_FUTEX } from "../../packages/waffle/proc/signals.ts"
import { Signal } from "../../packages/waffle/proc/types.ts"
import type { Runtime } from "../../packages/waffle/runtime.ts"
import { useGlobalWorkerRestore } from "../../packages/waffle/tests/helpers/test-worker.ts"
import { ThreadImageWorkers } from "../../packages/waffle/tests/threads-runtime-images.ts"
import { until } from "../../packages/waffle/tests/threads-runtime-regression-controls.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { withCommand } from "./command.ts"
import { testCwd } from "./cwd.ts"
import { testMman } from "./mman.ts"
import { profiles, stdFixture } from "./std.ts"

useGlobalWorkerRestore(afterEach)

const command = "/bin/threads"
const options = { cwd: "/work", deadlineMs: 60_000 }
const decoder = new TextDecoder()
const Case = {
  Joins: "joins",
  Stacks: "stacks",
  Recovery: "recovery",
  Wait: "wait",
  Trap: "trap",
} as const
type Case = (typeof Case)[keyof typeof Case]
const siblings = {
  [Case.Joins]: 3,
  [Case.Stacks]: MAX_PROCESS_THREADS,
  [Case.Recovery]: 2,
  [Case.Wait]: 1,
  [Case.Trap]: 1,
}

function isWaitParked(lane: SharedArrayBuffer): boolean {
  return (
    readWaitRegistration(parkLaneWaitCells(lane)) !== null &&
    Atomics.load(parkLaneStopAck(lane), 0) === JOB_STOP_ACK_FUTEX
  )
}

/** Nothing of the ended process maps its memory, and no Worker of it is left. */
async function expectRetired(
  images: ThreadImageWorkers,
  backing: () => SharedGuestSnapshot | undefined,
  label: string,
) {
  await until(() => backing()?.phase === "awaiting-collection", label)
  expect(backing()?.fence).toBe("passed")
  expect(backing()?.aliases).toEqual({ reserved: 0, transferred: 0, retained: 0 })
  for (const image of images.images) expect(images.stopped.has(image)).toBe(true)
}

async function interruptWait(
  runtime: Runtime,
  images: ThreadImageWorkers,
  backing: () => SharedGuestSnapshot | undefined,
) {
  const running = runtime.spawn(command, [Case.Wait], options)
  try {
    await until(() => {
      const lanes = Array.from(images.parkLanes.values())
      return lanes.length === 2 && lanes.every(isWaitParked)
    }, "main joining a parked Rust thread")
  } finally {
    await running.kill()
  }
  const result = await running.result
  await expectRetired(images, backing, "killed threaded command backing did not retire")
  expect(result.stopRequested).toBe("kill")
  expect(result.exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  expect(decoder.decode(result.stderr.bytes)).toBe("")
  expect(images.finished.size).toBe(2)
}

async function runJoined(
  runtime: Runtime,
  mode: typeof Case.Joins | typeof Case.Stacks | typeof Case.Recovery,
  images: ThreadImageWorkers,
  backing: () => SharedGuestSnapshot | undefined,
) {
  const service = await runtime.processes()
  const input = new TransformStream<Uint8Array>()
  const running = runtime.spawn(command, [mode, String(siblings[mode])], {
    ...options,
    stdin: input.readable,
  })
  const mainEnded = () => Array.from(images.finished).some((worker) => !images.tids.has(worker))
  /** The Workers that wait for the process's next thread. Only they may still map its memory. */
  const idle = () => Array.from(images.tids.keys()).filter((worker) => service.isIdleWorker(worker))
  const released = () =>
    images.returned.size === siblings[mode] &&
    backing()?.aliases.transferred === 1 + idle().length
  try {
    await until(() => mainEnded() || released(), `${mode} still owns thread mappings after join`)
    const joined = released()
    if (joined) {
      const kept = idle()
      expect(kept.length).toBeLessThanOrEqual(onlineCpuCount())
      expect(backing()?.aliases).toEqual({
        reserved: 0,
        transferred: 1 + kept.length,
        retained: 0,
      })
      for (const worker of images.tids.keys())
        expect(images.stopped.has(worker)).toBe(!kept.includes(worker))
      await input.writable.close()
    }
    const result = await running.result
    expect(decoder.decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(decoder.decode(result.stdout.bytes)).toBe(`waffle threads ${mode} ok\n`)
    expect(joined).toBe(true)
    await expectRetired(images, backing, `${mode} left its backing after its process ended`)
  } finally {
    await running.kill()
  }
}

async function exercise(runtime: Runtime, mode: Case, images: ThreadImageWorkers) {
  const ledger = runtime.sharedMemory
  const prior = new Set(ledger.snapshot().sharedGuests.map(({ id }) => id))
  const added = () => ledger.snapshot().sharedGuests.filter(({ id }) => !prior.has(id))
  const count = siblings[mode]
  if (mode === Case.Wait) await interruptWait(runtime, images, () => added()[0])
  else if (mode === Case.Trap) {
    const result = await runtime.run(command, [mode], options)
    expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
    expect(decoder.decode(result.stderr.bytes)).toContain("RuntimeError")
    expect(result.stdout.bytes).toHaveLength(0)
  } else {
    await runJoined(runtime, mode, images, () => added()[0])
  }
  expect(added()).toHaveLength(1)
  expect(added()[0]).toMatchObject({
    actualMaximumPages: THREAD_DEFAULT_MEMORY_PAGES,
    chargedBytes: THREAD_DEFAULT_MEMORY_PAGES * PAGE_BYTES,
  })
  expect(images.memories.size).toBe(1)
  expect(images.threadImages).toBe(count)
  expect(images.started.size).toBe(count)
  // A thread may run on the Worker of one that ended. Those alive at once each have their own.
  const workers = mode === Case.Stacks ? count : images.tids.size
  expect(images.images.size).toBe(1 + workers)
}

async function runCase(bytes: Uint8Array<ArrayBuffer>, mode: Case) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  try {
    await withCommand(command, bytes, (runtime) => exercise(runtime, mode, images))
    for (const image of images.images) expect(images.stopped.has(image)).toBe(true)
  } finally {
    restore()
  }
}

async function checkSharedStd(directory: string) {
  const build = await stdFixture(directory, WASI_THREADS_TARGET, testDeadline())
  for (const profile of profiles) {
    await testCwd(build, profile)
    await testMman(await build({ project: "process", bin: "mman", profile }))
    const bytes = await build({ project: "threads", bin: "waffle-threads", profile })
    expect(Number(inspectThreadSource(bytes)?.sourceMaximumPages)).toBe(THREAD_DEFAULT_MEMORY_PAGES)
    for (const mode of Object.values(Case)) await runCase(bytes, mode)
  }
}

test(
  "shared Unix std joins pthreads, recovers from refusal and retires interrupted Workers",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-threads-"))
    try {
      await checkSharedStd(directory)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
