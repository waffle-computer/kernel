/** What a page can still do with a runtime that did not start. */
import { afterEach, expect, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import type { StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import {
  Files,
  Kernel,
  kernelLayout,
  newMemory,
  PAGE_OWNER,
  SharedStore,
} from "../../kernel/core.ts"
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"

const SIZES = { pages: 512, processes: 32 }
const NO_ROOM = "no room for the page's process"
const NOT_THERE = new Error("GET /programs/manifest.json: 404")
const failing: StartMachine = () => Promise.reject(NOT_THERE)

/** A machine that starts, but has no process left for the page. `stop` ends it. */
const crowded =
  (stop: () => Promise<boolean>): StartMachine =>
  async () => {
    const at = kernelLayout(SIZES)
    const memory = newMemory(at)
    SharedStore.format(memory, at, false)
    const kernel = new Kernel(memory, at, PAGE_OWNER)
    const files = new Files(memory, at, PAGE_OWNER + 1)
    files.lock.mayPark = kernel.mutex.mayPark = false
    while (kernel.createHost(PAGE_OWNER) >= 0);
    return {
      kernel,
      files,
      image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
      watches: () => addedTo(kernel).watches,
      bring: () => Promise.reject(new Error("no file waits for its contents here")),
      stop,
    }
  }
const made: Made[] = []
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose()
})
/** The page tries once more, and this time it works. */
async function expectRetry(): Promise<void> {
  const next = makeRuntime({ "/bin/five": async () => 5 })
  made.push(next)
  expect(await next.runtime.run("/bin/five")).toMatchObject({ exit: { code: 5 } })
}

test("a start that failed is told by every call, can be disposed, and the page can start again", async () => {
  const runtime = createRuntime({}, failing)
  await expect(runtime.filesystem.ready()).rejects.toBe(NOT_THERE)
  await expect(runtime.run("/bin/five")).rejects.toBe(NOT_THERE)
  await expect(runtime.filesystem.readFile("/etc/passwd")).rejects.toBe(NOT_THERE)
  expect(await runtime.dispose()).toBeUndefined()
  expect(runtime.disposed).toBe(true)
  await expectRetry()
})

test("a runtime that is disposed before anybody heard of its failed start says nothing of it", async () => {
  const runtime = createRuntime({}, failing)
  expect(await runtime.dispose()).toBeUndefined()
  await expectRetry()
})

test("what goes wrong at the end of a runtime that never started is told as it is", async () => {
  const hook = new Error("the hook failed")
  const other = new Error("so did the other one")
  const one = createRuntime({}, failing)
  one.onDispose(() => Promise.reject(hook))
  await expect(one.filesystem.ready()).rejects.toBe(NOT_THERE)
  await expect(one.dispose()).rejects.toBe(hook)
  const two = createRuntime({}, failing)
  two.onDispose(() => Promise.reject(hook))
  two.onDispose(() => Promise.reject(other))
  // The youngest hook first.
  await expect(two.dispose()).rejects.toMatchObject({ errors: [other, hook] })
  await expectRetry()
})

test("a start that fails half way ends what it had started, once", async () => {
  let stops = 0
  const runtime = createRuntime(
    {},
    crowded(async () => {
      stops++
      return true
    }),
  )
  await expect(runtime.filesystem.ready()).rejects.toThrow(NO_ROOM)
  expect(await runtime.dispose()).toBeUndefined()
  expect(stops).toBe(1)
  await expectRetry()
})

/** The error of the end takes the place of the start's, and nobody tries the end again. */
test.failing(
  "a start that fails half way says why, although ending it failed too, and dispose ends it then",
  async () => {
    let stops = 0
    const runtime = createRuntime(
      {},
      crowded(async () => {
        if (++stops === 1) throw new Error("a Worker did not stop")
        return true
      }),
    )
    await expect(runtime.filesystem.ready()).rejects.toThrow(NO_ROOM)
    expect(await runtime.dispose()).toBeUndefined()
    expect(stops).toBe(2)
  },
)

/** `workspaceOwnership` is not built yet. */
test.failing.each([undefined, "the page has changed its mind"])(
  "a start whose signal is aborted already fails with the signal's reason: %p",
  async (why) => {
    const signal = AbortSignal.abort(why && new Error(why))
    const runtime = createRuntime({ filesystem: { workspaceOwnership: { signal } } }, failing)
    await expect(runtime.filesystem.ready()).rejects.toBe(signal.reason)
    expect(await runtime.dispose()).toBeUndefined()
  },
)

test("options that cannot be used leave nothing behind, and the page can start again", async () => {
  let starts = 0
  const counted: StartMachine = (...given) => {
    starts++
    return failing(...given)
  }
  const timezone = "Nowhere/At_All"
  expect(() => createRuntime({ filesystem: { timezone } }, counted)).toThrow()
  expect(starts).toBe(0)
  await expectRetry()
})
