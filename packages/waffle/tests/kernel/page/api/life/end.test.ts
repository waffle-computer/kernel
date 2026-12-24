/** The end of a runtime: nothing starts any more, and every hook gets its turn. */
import { expect, test } from "bun:test"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import { makeRuntime } from "../fake-worker.ts"

const LATE = "/bin/late"
/** So many turns of the page lie between the call and the end in the longest case. A command begins within a few. */
const MOST_TURNS = 12
/** A Worker looks each millisecond for something to run, and whether that was killed. */
const HOOK_MS = 10

test("a program that was asked for just before the end doesn't run beside the hooks", async () => {
  const besideHooks: number[] = []
  for (let turns = 0; turns < MOST_TURNS; turns++) {
    let running = 0
    const { runtime } = makeRuntime({
      [LATE]: async ({ sleep }) => {
        running++
        try {
          return await sleep()
        } finally {
          running--
        }
      },
    })
    await runtime.filesystem.ready()
    const command = runtime.run(LATE).catch(String)
    for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve))
    runtime.onDispose(async () => {
      await Bun.sleep(HOOK_MS)
      if (running > 0) besideHooks.push(turns)
    })
    await runtime.dispose()
    expect(await command).toBe("Error: Runtime was disposed while running a command")
  }
  expect(besideHooks).toEqual([])
})
test("after a start that failed, the hooks still run, and the end tells only what went wrong in it", async () => {
  const runtime = createRuntime({}, () => Promise.reject(new Error("no start")))
  const ran: string[] = []
  runtime.onDispose(() => void ran.push("first"))
  runtime.onDispose(() => {
    ran.push("second")
    throw new Error("bad hook")
  })
  expect(await runtime.dispose().catch(String)).toBe("Error: bad hook")
  expect(ran).toEqual(["second", "first"])
  expect(runtimeAvailability().state).toBe("free")
})
test("a hook can't begin to watch files, because nobody would end that", async () => {
  const { runtime } = makeRuntime({})
  await runtime.filesystem.ready()
  runtime.onDispose(() => void runtime.filesystem.watch("/tmp", {}))
  expect(await runtime.dispose().catch(String)).toBe("Error: Runtime is disposed")
  expect(runtimeAvailability().state).toBe("free")
})
