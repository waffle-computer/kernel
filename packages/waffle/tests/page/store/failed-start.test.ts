/** What a page can still do with a runtime that did not start. */
import { inTypeScript } from "../../../kernel/page/own/page-in-typescript.ts"
import { tryCreateHost } from "../../kernel/processes.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import type { Machine, StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import { machineOf } from "../../kernel/page/api/life/machine.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const NO_ROOM = "no room for the page's process"
const NOT_THERE = new Error("GET /programs/manifest.json: 404")
const failing: StartMachine = () => Promise.reject(NOT_THERE)

/** A machine that starts, but has no process left for the page. `stop` ends it. */
const crowded =
  (stop: Machine["stop"]): StartMachine =>
  async () => {
    const machine = machineOf(stop)
    while ((machine.core ? machine.core.newProcess() : tryCreateHost(inTypeScript(machine.kernel), PAGE_OWNER)) >= 0);
    return machine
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

test("a start that fails half way says why, although ending it failed too, and dispose ends it then", async () => {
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
})

test.each([undefined, "the page has changed its mind"])(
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
