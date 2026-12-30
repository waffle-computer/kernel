/** The filesystem for unit tests of products: whole files, watches and disposal. */
import { afterAll, expect, test } from "bun:test"
import { createTestFilesystem, type TestFilesystem } from "../../../../../testing/filesystem.ts"
import { memoryMachine } from "../../../../../testing/memory-machine.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { collectGarbage } from "../../../../collect-garbage.ts"
import { startLater } from "../start-later.ts"
import { errnoOf } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const MIB = 1024 * 1024

test("several live side by side, and say what a disk would keep", async () => {
  const [memory, disk] = await Promise.all([
    createTestFilesystem(),
    createTestFilesystem({ storage: "disk" }),
  ])
  expect((await memory.sync()).map(({ kind }) => kind)).toEqual(["volatile"])
  expect((await disk.sync()).map(({ kind }) => kind)).toEqual(["durable"])
  await Promise.all([memory.dispose(), disk.dispose()])
})
test("after its end every call says so, and the end is one", async () => {
  const filesystem = await createTestFilesystem({ storage: "disk" })
  const end = filesystem.dispose()
  expect(filesystem.dispose()).toBe(end)
  await end
  expect(await errnoOf(filesystem.sync())).toBe(Errno.EBADF)
  expect(await errnoOf(filesystem.root("/"))).toBe(Errno.EBADF)
  expect(await errnoOf(filesystem.reconcile("0", "x"))).toBe(Errno.EBADF)
})
// Only the full page API exposes watch. Use it here on the fixture's own machine.
test.each([true, false])("sync reports file changes to watches, disk: %p", async (isOnDisk) => {
  const { runtime, lastCalls, resolve } = startLater({ mounts: [{ at: "/", type: "tmpfs" }] })
  const { filesystem } = runtime
  resolve(memoryMachine(isOnDisk, 8 * MIB, lastCalls))
  const heard: (string | null)[] = []
  try {
    await filesystem.mkdirp("/dir")
    filesystem.watch("/dir", {
      onBatch: ({ events }) => void heard.push(...events.map(({ name }) => name)),
      onClose: () => void heard.push("closed"),
    })
    const root = await filesystem.root("/")
    expect(await root.stat(".")).toMatchObject({ uid: 1000, gid: 1000 })
    const all = Array.from({ length: 6 }, (_, at) => new Uint8Array(MIB).fill(at + 1))
    for (const [at, bytes] of all.entries()) await filesystem.writeFile(`/dir/${at}`, bytes)
    await filesystem.sync()
    for (const at of all.keys()) expect(heard).toContain(String(at))
    for (const [at, bytes] of all.entries())
      expect(await filesystem.readFile(`/dir/${at}`)).toEqual(bytes)
    expect(await filesystem.listFiles("/")).toHaveLength(all.length)
    expect(heard).not.toContain("closed")
  } finally {
    await runtime.dispose()
  }
  expect(heard.at(-1)).toBe("closed")
})

test("a full memory filesystem gives space back after truncation", async () => {
  const maxBytes = 4096
  const filesystem = await createTestFilesystem({ maxBytes })
  try {
    const root = await filesystem.root("/")
    const file = await root.open("one", { access: "write", create: true })
    const other = await root.open("two", { access: "write", create: true })
    const bytes = new Uint8Array(maxBytes).fill(1)
    expect(await file.write(bytes)).toBe(maxBytes)
    expect(await errnoOf(other.write(bytes))).toBe(Errno.ENOSPC)
    expect((await root.readFile("one")).bytes).toEqual(bytes)
    await file.truncate(0n)
    expect(await other.write(bytes)).toBe(maxBytes)
  } finally {
    await filesystem.dispose()
  }
})

const FIXTURES = 100

test("keeping a hundred disposed fixtures keeps none of their tables", async () => {
  const buffers = SharedArrayBuffer
  const memories = WebAssembly.Memory
  const tables: WeakRef<ArrayBufferLike>[] = []
  const kept: TestFilesystem[] = []
  globalThis.SharedArrayBuffer = new Proxy(buffers, {
    construct(target, [length]: [number]) {
      const buffer = new target(length)
      if (length > MIB) tables.push(new WeakRef(buffer))
      return buffer
    },
  })
  WebAssembly.Memory = new Proxy(memories, {
    construct(target, [options]: [WebAssembly.MemoryDescriptor]) {
      const memory = new target(options)
      if (memory.buffer.byteLength > MIB) tables.push(new WeakRef(memory.buffer))
      return memory
    },
  })
  try {
    for (let i = 0; i < FIXTURES; i++) {
      const storage = i % 2 === 0 ? "memory" : "disk"
      const fixture = await createTestFilesystem({ storage, maxBytes: MIB })
      kept.push(fixture)
      await fixture.dispose()
    }
  } finally {
    globalThis.SharedArrayBuffer = buffers
    WebAssembly.Memory = memories
  }
  expect(tables).toHaveLength(FIXTURES)
  const left = (): number => tables.filter((table) => table.deref() !== undefined).length
  await collectGarbage(() => left() === 0)
  expect(left()).toBe(0)
  for (const fixture of kept) expect(await errnoOf(fixture.sync())).toBe(Errno.EBADF)
}, 30_000)
