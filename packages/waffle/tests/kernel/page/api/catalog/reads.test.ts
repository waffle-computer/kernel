/** The page reads the files of installed programs, also those that nobody has run yet. */
import { SOURCE_WORDS } from "../../../../../kernel/tables/files.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { Readers } from "../../../../../kernel/page/api/catalog/readers.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { FileSizeLimitError } from "../../../../../kernel/page/types/files.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { errnoOf } from "../files/file-runtime.ts"
import {
  endWorlds,
  failureOf,
  receiptFor,
  Tool,
  TOOL_PATHS,
  until,
  wasmOf,
  World,
} from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endWorlds)

const BYTES = wasmOf(700_000, 7)
type Read = (world: World, directory: string, name: string) => Promise<Uint8Array | undefined>
const WAYS: readonly (readonly [string, Read])[] = [
  [
    "the whole file",
    ({ runtime }, directory, name) => runtime.filesystem.readFile(`${directory}/${name}`),
  ],
  [
    "the whole file below a folder",
    async ({ runtime }, directory, name) =>
      (await (await runtime.filesystem.root(directory)).readFile(name)).bytes,
  ],
  [
    "an open file",
    async ({ runtime }, directory, name) => {
      const root = await runtime.filesystem.root(directory)
      const file = await root.open(name, { access: "read" })
      const into = new Uint8Array(BYTES.length + 1)
      const count = await file.read(into)
      await file.close()
      return into.slice(0, count)
    },
  ],
  [
    "a revision",
    async ({ runtime }, directory, name) => {
      const root = await runtime.filesystem.root(directory)
      const reader = await root.openRevision(name)
      const into = new Uint8Array(Number(reader.size))
      await reader.read(into, 0n)
      await reader.close()
      return into
    },
  ],
]
const added = async (pkg: ProgramPackage): Promise<World> => {
  const world = new World()
  await world.runtime.programs.onDemand(pkg)
  return world
}

for (const path of TOOL_PATHS)
  test.each(WAYS)(`the page reads ${path}, which nobody has loaded, as %s`, async (_, read) => {
    const tool = new Tool({ bytes: BYTES })
    const world = await added(tool.pkg)
    const at = path.lastIndexOf("/")
    const [directory, name] = [path.slice(0, at), path.slice(at + 1)]
    expect(await read(world, directory, name)).toEqual(BYTES)
    expect(await read(world, directory, name)).toEqual(BYTES)
    expect(tool.loads).toBe(1)
  })
test.each(WAYS)(
  "%s of a program that can't be loaded can't be read, and the next read tries again",
  async (_, read) => {
    const tool = new Tool({ bytes: BYTES, failures: 1 })
    const world = await added(tool.pkg)
    expect(await failureOf(read(world, "/usr/bin", "tool"))).toBeInstanceOf(Error)
    expect(await read(world, "/usr/bin", "tool")).toEqual(BYTES)
  },
)

/** What both calls say of its size. */
const sizesOf = async ({ runtime: { filesystem } }: World): Promise<unknown> => {
  const [plain, below] = [
    await filesystem.stat("/usr/bin/tool"),
    await (await filesystem.root("/usr/bin")).stat("tool"),
  ]
  return [plain?.size, plain?.pending, Number(below.size), below.pending]
}
test("with a receipt the size is right before anybody has loaded the program", async () => {
  const tool = new Tool({ bytes: BYTES, prepared: await receiptFor(BYTES) })
  const world = await added(tool.pkg)
  const right = [BYTES.length, undefined, BYTES.length, undefined]
  expect(await sizesOf(world)).toEqual(right)
  expect(tool.loads).toBe(0)
  await world.runtime.programs.preload("tool")
  expect(await sizesOf(world)).toEqual(right)
})
test("without one the page hears that nobody knows the size, until the program is loaded", async () => {
  const tool = new Tool({ bytes: BYTES })
  const world = await added(tool.pkg)
  expect(await sizesOf(world)).toEqual([1, true, 1, true])
  expect(tool.loads).toBe(0)
  await world.runtime.filesystem.readFile("/usr/bin/tool")
  expect(await sizesOf(world)).toEqual([BYTES.length, undefined, BYTES.length, undefined])
})
test("a limit counts for the real size", async () => {
  const world = await added(new Tool({ bytes: BYTES }).pkg)
  const { filesystem } = world.runtime
  const read = (maxBytes: number) => filesystem.readFile("/bin/tool", { maxBytes })
  expect(await failureOf(read(BYTES.length - 1))).toBeInstanceOf(FileSizeLimitError)
  expect(await read(BYTES.length)).toEqual(BYTES)
})
// In WebKit a listener keeps the bytes of the program for as long as the signal lives.
test("a read leaves nobody behind who listens to its signal", async () => {
  const { runtime } = await added(new Tool({ bytes: BYTES }).pkg)
  const { signal } = new AbortController()
  const [adds, removes] = [spyOn(signal, "addEventListener"), spyOn(signal, "removeEventListener")]
  for (const path of TOOL_PATHS)
    expect(await runtime.filesystem.readFile(path, { signal })).toEqual(BYTES)
  const gone = new Set(removes.mock.calls.map(([, listener]) => listener))
  expect(adds).toHaveBeenCalled()
  expect(adds.mock.calls.filter(([, listener]) => !gone.has(listener))).toEqual([])
})
test("a read that is given up fails at once, and the load goes on for the next one", async () => {
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ bytes: BYTES, gate: gate.promise })
  const { filesystem } = (await added(tool.pkg)).runtime
  const stop = new AbortController()
  const read = failureOf(filesystem.readFile("/usr/bin/tool", { signal: stop.signal }))
  await until(() => tool.loads > 0)
  const reason = new Error("no longer")
  stop.abort(reason)
  expect(await read).toBe(reason)
  const next = filesystem.readFile("/usr/bin/tool")
  gate.resolve()
  expect(await next).toEqual(BYTES)
  expect(tool.loads).toBe(1)
})
test("a program that was moved before anybody ran it has no bytes, and a read says so", async () => {
  const tool = new Tool({ bytes: BYTES })
  const { filesystem } = (await added(tool.pkg)).runtime
  await filesystem.move("/usr/bin/tool", "/tmp/moved")
  expect(await errnoOf(filesystem.readFile("/tmp/moved"))).toBe(Errno.EIO)
  expect(await filesystem.readFile("/bin/tool")).toEqual(BYTES)
  expect(await errnoOf(filesystem.readFile("/tmp/moved"))).toBe(Errno.EIO)
})

test("one cancelled reader leaves a shared program download to the other reader", async () => {
  const readers = new Readers()
  const waiting = Promise.withResolvers<Uint8Array>()
  const signals: AbortSignal[] = []
  const load = (signal: AbortSignal) => {
    signals.push(signal)
    return waiting.promise
  }
  const stop = new AbortController()
  const first = failureOf(readers.read(stop.signal, load))
  const second = readers.read(new AbortController().signal, load)
  stop.abort()
  expect(await first).toBe(stop.signal.reason)
  expect(signals.map((signal) => signal.aborted)).toEqual([false])
  waiting.resolve(BYTES)
  expect(await second).toBe(BYTES)
})

test("a cancelled read never asks the next package for the same bytes", async () => {
  const supplies = new Supplies()
  const source = new Int32Array(SOURCE_WORDS)
  const cancelled = new AbortController()
  let next = 0
  supplies.add(source, async () => {
    cancelled.abort()
    throw new Error("the first package gave up")
  })
  supplies.add(source, async () => {
    next++
    return BYTES
  })
  const read = supplies.contents(source, cancelled.signal, 0)
  expect(await failureOf(read)).toBe(cancelled.signal.reason)
  expect(next).toBe(0)
})

test("a read follows replacements even across an empty supplier list, but eventually stops", async () => {
  const supplies = new Supplies()
  const source = new Int32Array(SOURCE_WORDS)
  let calls = 0
  const first = new Error("the first failure")
  function replace() {
    const remove = supplies.add(source, async () => {
      remove()
      calls++
      if (calls < 10) replace()
      throw calls === 1 ? first : new Error("another failure")
    })
  }
  replace()
  const read = supplies.contents(source, new AbortController().signal, 0)
  expect(await failureOf(read)).toBe(first)
  expect(calls).toBeGreaterThan(1)
  expect(calls).toBeLessThan(10)
})

test("a read ignores an uninstalled package's abort and keeps the first source error", async () => {
  const supplies = new Supplies()
  const source = new Int32Array(SOURCE_WORDS)
  const missing = new Error("not found")
  for (const error of [new DOMException("removed", "AbortError"), missing, new Error("lost")])
    supplies.add(source, async () => {
      throw error
    })
  const read = supplies.contents(source, new AbortController().signal, 0)
  expect(await failureOf(read)).toBe(missing)
})
