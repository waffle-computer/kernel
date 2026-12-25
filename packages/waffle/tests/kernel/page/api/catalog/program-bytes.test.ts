/** Where the bytes of an installed program come from when it forks, and its copies for that have to be made. */
import { afterEach, expect, test } from "bun:test"
import {
  CONTINUATION_PROFILE,
  type PreparedReceipt,
} from "../../../../../core/wasi/prepared-receipt.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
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

afterEach(endWorlds)

const SIZE = 1000
const RIGHT = wasmOf(SIZE, 1)
const { signal } = new AbortController()

/** The tool has begun, a Worker has told of it, and the page can be asked for its bytes. */
async function started() {
  const world = new World(toolBehaviours(tell))
  const { runtime, image, programBytes } = world
  const server = { answer: async () => RIGHT, loads: 0 }
  const prepared: PreparedReceipt = { ...(await receiptFor(RIGHT)), fork: CONTINUATION_PROFILE }
  const [path, ...aliases] = TOOL_PATHS
  const source = async (): Promise<Uint8Array> => (server.loads++, server.answer())
  const pkg = { name: "tool", programs: [{ path, aliases, source, prepared }] }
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
test("the end of the page doesn't wait for a package that goes and still has to bring them", async () => {
  const { world, server, installed, removeAll } = await started()
  await removeAll()
  server.answer = () => new Promise(() => {})
  const gone = installed.dispose()
  await until(() => server.loads === 2)
  await world.runtime.dispose()
  await gone
})
