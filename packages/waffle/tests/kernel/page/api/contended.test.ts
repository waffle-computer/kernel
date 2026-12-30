/** The page's calls while somebody else takes the kernel's lock all the time. */
import { handlesOf } from "../../audit/handles.ts"
import { afterAll, expect, test } from "bun:test"
import type { KernelLayout } from "../../../../kernel/tables/memory.ts"
import { MountField, MountState } from "../../../../kernel/tables/store.ts"
import { mountRow, volumesOf } from "../../../../kernel/tables/mounts.ts"
import { type Behaviour, makeRuntime } from "./fake-worker.ts"
import { type Rivalry, Turn } from "./lock-rival.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const ROUNDS = 20
const STARTS = 40
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const programs: Record<string, Behaviour> = {
  "/bin/cat": async ({ read, write }) => {
    for (let bytes = await read(0); bytes; bytes = await read(0)) await write(1, bytes)
    return 0
  },
  "/bin/sleep": ({ sleep }) => sleep(),
}
const rival = new Worker(new URL("./lock-rival.ts", import.meta.url))
afterAll(() => rival.terminate())

/** Does `work` with a new runtime, and ends that. */
async function contended<T>(
  work: (made: ReturnType<typeof makeRuntime>) => Promise<T>,
): Promise<T> {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const begin = async (memory: SharedArrayBuffer, at: KernelLayout): Promise<void> => {
    rival.postMessage({ memory, at, state } satisfies Rivalry)
    while (Atomics.load(state, 0) === Turn.NOT_YET) await Bun.sleep(0)
  }
  const made = makeRuntime(programs, {}, begin)
  try {
    return await work(made)
  } finally {
    await made.runtime.dispose()
    Atomics.store(state, 0, Turn.OVER)
  }
}

test("a runtime starts, runs commands and writes files", async () => {
  for (let round = 0; round < ROUNDS; round++)
    await contended(async ({ runtime }) => {
      const { filesystem } = runtime
      const words = [`one ${round}`, `two ${round}`]
      const all = await Promise.all(
        words.map((word) => runtime.run("/bin/cat", [], { stdin: encoder.encode(word) })),
      )
      expect(all.map(({ stdout }) => decoder.decode(stdout.bytes))).toEqual(words)
      await filesystem.writeFile("/tmp/file", words[0]!)
      expect(await filesystem.readText("/tmp/file")).toBe(words[0]!)
    })
}, 60_000)
test("a start leaves no file open", async () => {
  await contended(async ({ runtime, files }) => {
    await runtime.filesystem.ready()
    const before = handlesOf(files).length
    for (let start = 0; start < STARTS; start++) {
      const { exit } = await runtime.run("/bin/cat")
      expect(exit).toEqual({ kind: "exited", code: 0, status: 0 })
    }
    expect(handlesOf(files).length).toBe(before)
  })
}, 60_000)
test("a runtime ends while a command starts, and its hooks still use files", async () => {
  for (let round = 0; round < ROUNDS; round++)
    await contended(async ({ runtime }) => {
      const { filesystem } = runtime
      await filesystem.ready()
      runtime.onDispose(() => filesystem.writeFile("/tmp/last", "in a hook"))
      const refused = runtime.run("/bin/sleep").then(() => "it ended", String)
      await runtime.dispose()
      expect(await refused).toBe("Error: Runtime was disposed while running a command")
    })
}, 60_000)
test("file systems come and go, and leave nothing", async () => {
  for (let round = 0; round < ROUNDS; round++)
    await contended(async ({ runtime, files }) => {
      const { filesystem, mounts } = runtime
      await filesystem.ready()
      const before = [mounts.list().length, handlesOf(files).length]
      const { id } = await mounts.mount({ at: "/a/b", type: "tmpfs", createMountPoint: true })
      for (let file = 0; file < 10; file++) await filesystem.writeFile(`/a/b/c/${file}`, "x")
      await mounts.unmount(id)
      expect([mounts.list().length, handlesOf(files).length]).toEqual(before)
      expect(await filesystem.listFiles("/a")).toEqual([])
      const rows = volumesOf(files.w).map((volume) => files.w[mountRow(volume) + MountField.STATE])
      expect(rows).toEqual(rows.map(() => MountState.MOUNTED))
    })
}, 60_000)
