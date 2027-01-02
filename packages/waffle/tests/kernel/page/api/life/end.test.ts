/** The end of a runtime: nothing starts any more, and every hook gets its turn. */
import { afterAll, expect, test } from "bun:test"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import { VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { makeRuntime } from "../fake-worker.ts"
import { startLater } from "../start-later.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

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
test("what goes wrong in a system after its last save comes out at the end, and isn't called a loss", async () => {
  const { runtime, resolve } = startLater({ filesystem: { storage: "opfs", name: "work" } })
  resolve(machineOf(() => Promise.reject(new Error("late"))))
  await runtime.filesystem.ready()
  const failure = await runtime.dispose().catch((error: unknown) => error)
  expect(String(failure)).toBe("Error: late")
  expect((failure as { readonly code?: string }).code).toBeUndefined()
  expect(runtimeAvailability().state).toBe("free")
})
test("a watch that a hook or a later call opens ends at once, and without an error", async () => {
  const { runtime } = makeRuntime({})
  await runtime.filesystem.ready()
  const heard: string[] = []
  const watch = async (who: string): Promise<void> => {
    const opened = runtime.filesystem.watch("/tmp", {
      onError: (error) => void heard.push(`${who}: ${error}`),
      // Whoever opens it has it by then.
      onClose: () => void heard.push(`${who}: closed, ${opened.closed instanceof Promise}`),
    })
    await opened.closed
  }
  runtime.onDispose(() => watch("hook"))
  await runtime.dispose()
  await watch("late")
  expect(heard).toEqual(["hook: closed, true", "late: closed, true"])
  expect(runtimeAvailability().state).toBe("free")
})
test("an end that couldn't save the files names the workspace as the app does", async () => {
  const name = "my app 1.5"
  const { runtime, resolve } = startLater({ filesystem: { storage: "opfs", name } })
  resolve(machineOf(async () => "The disk Worker was writing the volume."))
  await runtime.filesystem.ready()
  const failure: unknown = await runtime.dispose().catch((error: unknown) => error)
  expect(failure).toMatchObject({
    code: VfsErrorCode.OwnerLost,
    message: `The runtime ended before all files were saved in the workspace "${name}". The disk Worker was writing the volume.`,
  })
})
