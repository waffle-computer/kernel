/** Where the bytes of an installed program come from when it forks, and its copies for that have to be made. */
import { afterAll, afterEach, expect, test } from "bun:test"
import {
  CONTINUATION_PROFILE,
  type PreparedReceipt,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { SOURCE_WORDS } from "../../../../../kernel/tables/files.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { chooseForFile } from "../../../scene.ts"
import {
  endWorlds,
  receiptFor,
  tell,
  TOOL_PATHS,
  toolBehaviours,
  until,
  wasmOf,
  World,
} from "./world.ts"

await chooseForFile(afterAll)

afterEach(endWorlds)

const SIZE = 1000
const RIGHT = wasmOf(SIZE, 1)
const { signal } = new AbortController()

const receiptOfTool = async (): Promise<PreparedReceipt> => ({
  ...(await receiptFor(RIGHT)),
  fork: CONTINUATION_PROFILE,
})
/** The tool has begun, a Worker has told of it, and the page can be asked for its bytes. */
async function started(more: { readonly adapter?: string } = {}) {
  const world = new World(toolBehaviours(tell))
  if (more.adapter) world.runtime.registerAdapter(more.adapter, "https://site.example/tool.js")
  const { runtime, image, programBytes } = world
  const server = { answer: async () => RIGHT, loads: 0 }
  const prepared = await receiptOfTool()
  const [path, ...aliases] = TOOL_PATHS
  const source = async (): Promise<Uint8Array> => (server.loads++, server.answer())
  const pkg = { name: "tool", programs: [{ path, aliases, source, prepared, ...more }] }
  const installed = await installPrograms(runtime, [pkg])
  await world.exit(path)
  const number = image.vouched.add(await sourceOf(RIGHT), SIZE)
  // Others have it already.
  programBytes.heard(number, true, wasmOf(SIZE, 9))
  const removeAll = async (): Promise<void> => {
    for (const each of TOOL_PATHS) await runtime.filesystem.remove(each)
  }
  return { world, server, installed, removeAll, get: () => programBytes.bytesOf(number, signal) }
}
test("they come from any of its files that still has them, and nobody asks the package", async () => {
  const { world, server, get } = await started()
  expect(await get()).toEqual(RIGHT)
  // The second name has a file of its own once somebody has used it.
  await world.exit(TOOL_PATHS[1])
  await world.replace(TOOL_PATHS[0], "something else")
  expect(await get()).toEqual(RIGHT)
  expect(server.loads).toBe(1)
})
test("the same for a program with an adapter, whose files await something else than its hash", async () => {
  const { server, removeAll, get } = await started({ adapter: "tool" })
  expect(await get()).toEqual(RIGHT)
  expect(server.loads).toBe(1)
  await removeAll()
  expect(await get()).toEqual(RIGHT)
  expect(server.loads).toBe(2)
})
test("they come from the package when its files are gone or changed, and those stay as they are", async () => {
  const { world, server, removeAll, get } = await started()
  await removeAll()
  expect(await get()).toEqual(RIGHT)
  await world.runtime.filesystem.writeFile(TOOL_PATHS[0], wasmOf(SIZE, 2))
  expect(await get()).toEqual(RIGHT)
  expect(server.loads).toBe(3)
  expect(await world.runtime.filesystem.readFile(TOOL_PATHS[0])).toEqual(wasmOf(SIZE, 2))
  expect(await world.mode(TOOL_PATHS[1])).toBeUndefined()
})
test("other bytes than those that it began with are refused", async () => {
  const { server, removeAll, get } = await started()
  await removeAll()
  server.answer = async () => wasmOf(SIZE, 2)
  await expect(get()).rejects.toThrow(
    "Program /usr/bin/tool is another one now than when it was started",
  )
})
test("the page keeps them when the package goes", async () => {
  const { world, server, installed, get } = await started()
  await installed.dispose()
  expect(await world.mode(TOOL_PATHS[0])).toBeUndefined()
  expect(await get()).toEqual(RIGHT)
  expect(server.loads).toBe(1)
})
test("what the page keeps when a package goes is its own, whatever the app does with its buffer", async () => {
  const { server, installed, removeAll, get } = await started()
  const buffer = RIGHT.slice()
  server.answer = async () => buffer
  await removeAll()
  await installed.dispose()
  expect(server.loads).toBe(2)
  buffer.fill(0)
  expect(await get()).toEqual(RIGHT)
})
test("the same when the package answers with a Buffer, as readFile does", async () => {
  const { server, installed, removeAll, get } = await started()
  const buffer = Buffer.from(RIGHT)
  server.answer = async () => buffer
  await removeAll()
  await installed.dispose()
  expect(server.loads).toBe(2)
  buffer.fill(0)
  expect(await get()).toEqual(RIGHT)
})
test("a package that goes while its program loads is asked for nothing afterwards", async () => {
  // The moment that matters lies somewhere between the answer of the package and the end of the load.
  for (let turns = 0; turns < 20; turns++) {
    const world = new World(toolBehaviours(tell))
    const { runtime, image, programBytes } = world
    await runtime.programs.ready
    // An earlier page has left its files in the saved volume, so they stay.
    const files = world.placeFiles()
    for (const each of TOOL_PATHS)
      await files.patient(() => {
        files.actFor(0, 0)
        return files.imageFile(each, crypto.getRandomValues(new Int32Array(SOURCE_WORDS)), 1)
      })
    const answered = Promise.withResolvers<void>()
    let isGone = false
    const source = async (): Promise<Uint8Array> => {
      if (isGone) throw new Error("asked after its end")
      answered.resolve()
      return RIGHT
    }
    const dispose = async (): Promise<void> => void (isGone = true)
    const prepared = await receiptOfTool()
    const [path, ...aliases] = TOOL_PATHS
    const programs = [{ path, aliases, source, prepared }]
    const installed = await installPrograms(runtime, [{ name: "tool", programs, dispose }])
    const run = world.exit(path).catch(() => undefined)
    await answered.promise
    for (let i = 0; i < turns; i++) await undefined
    await installed.dispose()
    await run
    // Somebody starts a copy of it later, and the Worker sends the bytes.
    const number = image.vouched.add(await sourceOf(RIGHT), SIZE)
    programBytes.heard(number, true, RIGHT)
    expect(await programBytes.bytesOf(number, signal), `after ${turns} turns`).toEqual(RIGHT)
    await endWorlds()
  }
})
test("the end of the page doesn't wait for a package that goes and still has to bring them", async () => {
  const { world, server, installed, removeAll } = await started()
  await removeAll()
  server.answer = () => new Promise(() => {})
  const gone = installed.dispose()
  await until(() => server.loads === 2)
  await world.runtime.dispose()
  await gone
})
