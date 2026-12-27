/** The start and the end of a booted system on real tables, whose programs are functions here. */
import { afterAll, expect, test } from "bun:test"
import type { Runtime } from "../../../../../runtime.ts"
import { mockDomEnvironment } from "../../../../fixtures/display/mock-display.ts"
import { Errno, G, P, PROC_BASE } from "../../../core.ts"
import { makeRuntime } from "../fake-worker.ts"
import { startLater } from "../start-later.ts"
import { messageOf } from "../terminals/looking.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const INIT = "/bin/init"
const STOPPED = { kind: "stopped" } as const
/** More than all blocks of these tables. */
const TOO_LONG = "x".repeat(8 << 20)

test("process number 1 has that number from its first moment on, and the next process another one than the page", async () => {
  const seen: number[] = []
  const { runtime, worker } = makeRuntime({
    [INIT]: async ({ slot }) => {
      const row = PROC_BASE + slot * P.WORDS
      for (const word of [P.Pid, P.Group, P.Session]) seen.push(worker.words[row + word]!)
      const child = worker.fork(slot)
      seen.push(worker.proc(child, P.Pid))
      worker.end(child, 0)
      return 0
    },
  })
  const { result } = await runtime.boot(INIT)
  expect(await result).toMatchObject({ kind: "init-exited", exit: { code: 0 } })
  expect(seen.slice(0, 3)).toEqual([1, 1, 1])
  expect(seen[3]).toBeGreaterThan(2)
  await runtime.dispose()
})
test("a start that the kernel refuses leaves no process number 1", async () => {
  const { runtime, worker } = makeRuntime({ [INIT]: ({ sleep }) => sleep() })
  const refused = await runtime.boot(INIT, { args: [TOO_LONG] }).catch((error: unknown) => error)
  expect(refused).toMatchObject({ errno: Errno.NOMEM })
  expect(worker.words[G.First]).toBe(0)
  // Number 1 stays for the next one that asks.
  expect(worker.words[G.NextPid]).toBeGreaterThan(1)
  expect(worker.audit()).toEqual([])
  await runtime.dispose()
})
test("the end of the runtime ends the system, and its result says so", async () => {
  const { runtime, worker } = makeRuntime({ [INIT]: ({ sleep }) => sleep() })
  const system = await runtime.boot(INIT)
  const disposed = runtime.dispose()
  expect(() => system.openTerminal()).toThrow("Runtime is disposed")
  await disposed
  expect(await system.result).toEqual(STOPPED)
  expect(await system.forceStop()).toEqual(STOPPED)
  expect((await system.console.output.getReader().read()).done).toBe(true)
  expect(worker.audit()).toEqual([])
})
test("a runtime that ends before it has started boots nothing", async () => {
  const { runtime, reject } = startLater({})
  const booting = messageOf(runtime.boot(INIT))
  const disposed = runtime.dispose()
  reject(new Error("no start"))
  expect(await booting).not.toBe("nothing")
  await disposed
})
test("a result comes when the terminals are over with all their output", async () => {
  const { runtime } = makeRuntime({ [INIT]: async () => 0 })
  const { console, result } = await runtime.boot(INIT)
  await result
  expect(() => console.write(new Uint8Array(1))).toThrow("Terminal is closed")
  await runtime.dispose()
})
test("a runtime that has started a command or a terminal boots nothing", async () => {
  const starts: readonly ((runtime: Runtime) => unknown)[] = [
    (runtime) => runtime.run(INIT),
    (runtime) => runtime.openTerminal(),
  ]
  for (const start of starts) {
    const { runtime } = makeRuntime({ [INIT]: async () => 0 })
    await start(runtime)
    expect(await messageOf(runtime.boot(INIT))).toBe(
      "A runtime with commands or terminals can't boot",
    )
    await runtime.dispose()
  }
})
test("wrong options are refused, and the runtime can still boot", async () => {
  const { runtime } = makeRuntime({ [INIT]: async () => 0 })
  for (const console of [{ cols: 0 }, { rows: 0.5 }])
    await expect(runtime.boot(INIT, { console })).rejects.toThrow(RangeError)
  await expect(runtime.boot("init")).rejects.toThrow(TypeError)
  await expect(runtime.boot(INIT, { cwd: "tmp" })).rejects.toThrow(TypeError)
  expect(await (await runtime.boot(INIT)).result).toMatchObject({ kind: "init-exited" })
  await runtime.dispose()
})
test("foreign and revoked graphics sessions leave process number 1 free for a later boot", async () => {
  const { runtime, started } = makeRuntime({ [INIT]: async () => 0 })
  const cleanups: (() => unknown)[] = []
  mockDomEnvironment(cleanups)
  try {
    const foreign = { revoke() {} }
    const refused = await messageOf(runtime.boot(INIT, { graphics: foreign }))
    expect(refused).toBe("Foreign graphics session")
    const display = await runtime.display()
    const graphics = display.createGraphicsSession(() => {})
    graphics.revoke()
    await expect(runtime.boot(INIT, { graphics })).rejects.toThrow("Revoked graphics session")
    expect(started).toEqual([])
    const session = display.createGraphicsSession(() => {})
    const system = await runtime.boot(INIT, { graphics: session })
    expect(await system.result).toMatchObject({ kind: "init-exited", exit: { code: 0 } })
    expect(started).toEqual([INIT])
  } finally {
    await runtime.dispose()
    for (const clean of cleanups.reverse()) clean()
  }
})
