/** More commands at once than the tables have room for. */
import { KernelError } from "../../../../../kernel/page/own/kernel-error.ts"
import { Errno, MAX_FDS } from "../../../../../kernel/tables/layout.ts"
import { countsOf } from "../../../audit/counts.ts"
import type { KernelTables } from "../../../audit/processes.ts"
import { afterAll, expect, test } from "bun:test"
import { makeRuntime } from "../fake-worker.ts"
import { openStreams } from "../../../../../kernel/page/api/streams.ts"
import { openPage } from "./page-process.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const COMMANDS = 300

test("of many commands at once, as many run as there is room for", async () => {
  let look!: KernelTables
  let rows = 0
  const programs = { "/bin/sleep": ({ sleep }: { sleep(): Promise<never> }) => sleep() }
  const { runtime, started } = makeRuntime(programs, {}, (memory, at) => {
    look = { words: new Int32Array(memory), at }
    rows = at.processes
    return Promise.resolve()
  })
  try {
    await runtime.filesystem.ready()
    const before = countsOf(look)
    const room = rows - before.processes
    const refused: string[] = []
    const commands = Array.from({ length: COMMANDS }, () => runtime.spawn("/bin/sleep"))
    for (const { result } of commands)
      void result.then(({ exit }) => {
        if (exit?.kind === "start-failed") refused.push(exit.error)
      })
    while (refused.length + started.length < COMMANDS) await Bun.sleep(1)
    expect(started).toHaveLength(room)
    expect(refused).toEqual(Array.from({ length: COMMANDS - room }, () => "EAGAIN"))
    await Promise.all(commands.map((command) => command.kill()))
    while (!Bun.deepEquals(countsOf(look), before)) await Bun.sleep(1)
  } finally {
    await runtime.dispose()
  }
})
test("a command that finds room for only some of its pipes takes none", async () => {
  const page = await openPage()
  try {
    // Three pipes take six descriptors. The next command would only get some of them.
    const commands = Math.floor(MAX_FDS / 6)
    const start = page.counts()
    for (let i = 0; i < commands; i++) await openStreams(page.process, {})
    const before = page.counts()
    expect(before.pipes).toBe(start.pipes + commands * 3)
    const refused = openStreams(page.process, {})
    await expect(refused).rejects.toBeInstanceOf(KernelError)
    await expect(refused).rejects.toMatchObject({ errno: Errno.MFILE })
    expect(page.counts()).toEqual(before)
    await openStreams(page.process, { stdin: "closed", stdout: "closed" })
    expect(page.counts().pipes).toBe(before.pipes + 1)
  } finally {
    await page.stop()
  }
})
