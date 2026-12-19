import { afterEach, expect, jest, test } from "bun:test"
import { execProgress, successorEntered } from "./fixtures/thread-exec.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { testCap } from "./subprocess-caps.js"
import { ExecSetup, runVariant } from "./threaded-exec-browser.js"
import { SPAWN_AGAIN } from "./threads-guest-module.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
afterEach(() => jest.useRealTimers())

const variant = "secondary, raw"
const commandMs = 15_000

function launch(setup = new ExecSetup()) {
  const images = new ThreadImageWorkers()
  const command = Promise.withResolvers<number>()
  const result = setup.result(images, variant, () => command.promise)
  return { images, command, result }
}

function memory() {
  return new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 })
}

async function post(images: ThreadImageWorkers) {
  const main = memory()
  images.onMemory!(main)
  images.memories.add(main)
  // Let the race transfer ownership to the result timer without advancing the clock.
  for (let turn = 0; turn < 100 && images.onMemory; turn++) await Promise.resolve()
  expect(images.onMemory).toBeUndefined()
  expect(jest.getTimerCount()).toBe(1)
}

test("cold starts share a minute, excluding the time spent running each command", async () => {
  jest.useFakeTimers()
  const setup = new ExecSetup()
  for (const delay of [35_000, 10_000, 5_000]) {
    const { images, command, result } = launch(setup)
    jest.advanceTimersByTime(delay)
    await post(images)
    jest.advanceTimersByTime(commandMs - 1)
    command.resolve(47)
    expect(await result).toBe(47)
    expect(jest.getTimerCount()).toBe(0)
  }
  const last = launch(setup)
  jest.advanceTimersByTime(10_000)
  await expect(last.result).rejects.toThrow(`${variant}: setup before first image bootstrap`)
  expect(last.images.onMemory).toBeUndefined()
  last.command.reject(new Error("disposed after timeout"))
  expect(jest.getTimerCount()).toBe(0)
})

test("a result or rejection before the first post ends setup and releases its timer", async () => {
  jest.useFakeTimers()
  const early = launch()
  early.command.resolve(1)
  expect(await early.result).toBe(1)
  expect(early.images.onMemory).toBeUndefined()
  const failed = launch()
  const reason = new Error("load failed")
  failed.command.reject(reason)
  await expect(failed.result).rejects.toBe(reason)
  expect(failed.images.onMemory).toBeUndefined()
  expect(jest.getTimerCount()).toBe(0)
})

test("posting an image starts the command limit even if no guest instruction runs", async () => {
  jest.useFakeTimers()
  const { images, result } = launch()
  await post(images)
  jest.advanceTimersByTime(commandMs)
  await expect(result).rejects.toThrow(`${variant}: waiting for main guest entry`)
  expect(jest.getTimerCount()).toBe(0)
})

test("a thread start notice does not prove sibling entry", async () => {
  jest.useFakeTimers()
  const { images, result } = launch()
  await post(images)
  images.signal(execProgress.mainEntered)
  images.signal(execProgress.spawnResult, 2)
  images.started.add(2)
  jest.advanceTimersByTime(commandMs)
  await expect(result).rejects.toThrow(`${variant}: waiting for sibling guest entry`)
})

test("exec and successor entry change the diagnosis without extending the command limit", async () => {
  jest.useFakeTimers()
  const { images, result } = launch()
  await post(images)
  jest.advanceTimersByTime(commandMs - 1)
  images.signal(execProgress.mainEntered)
  images.signal(execProgress.spawnResult, 2)
  images.signal(execProgress.siblingEntered)
  images.signal(execProgress.requesting)
  const successor = memory()
  images.memories.add(successor)
  Atomics.store(
    new Int32Array(successor.buffer),
    successorEntered / Int32Array.BYTES_PER_ELEMENT,
    1,
  )
  jest.advanceTimersByTime(1)
  await expect(result).rejects.toThrow(`${variant}: successor entered, waiting for command result`)
  expect(jest.getTimerCount()).toBe(0)
})

function refusalReport(failure: Error): unknown {
  try {
    return JSON.parse(failure.message)
  } catch {
    throw failure
  }
}

test.each([false, true])(
  "a refused spawn exits with errno and tears down the runtime (secondary=%s)",
  async (secondary) => {
    const images = new ThreadImageWorkers()
    images.refusedThreadPosts = 1
    const original = globalThis.Worker
    const failure = await runVariant(new ExecSetup(), secondary, false, true, images).catch(
      (error: unknown) => error,
    )
    if (!(failure instanceof Error)) throw new Error("expected a refused spawn")
    expect(refusalReport(failure)).toMatchObject({
      exit: { kind: "exited", code: -SPAWN_AGAIN },
      progress: `thread-spawn refused with errno ${-SPAWN_AGAIN}`,
    })
    expect(images.word(execProgress.spawnResult)).toBe(SPAWN_AGAIN)
    expect(images.word(execProgress.requesting)).toBe(0)
    expect(images.onMemory).toBeUndefined()
    expect(globalThis.Worker).toBe(original)
    for (const image of images.images) expect(images.stopped.has(image)).toBe(true)
  },
  // Give setup, the command and both-image fence checks time to fail before runtime disposal.
  testCap(1, 60_000 + 2 * commandMs),
)
