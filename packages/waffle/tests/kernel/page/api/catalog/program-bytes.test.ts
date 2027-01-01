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
  settle,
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
  const answer = async (_signal: AbortSignal): Promise<Uint8Array> => RIGHT
  const server = { answer, loads: 0 }
  const prepared = await receiptOfTool()
  const [path, ...aliases] = TOOL_PATHS
  const source = async (signal: AbortSignal): Promise<Uint8Array> => (
    server.loads++,
    server.answer(signal)
  )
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
for (const [what, copy] of [
  ["its buffer", (): Uint8Array => RIGHT.slice()],
  ["a Buffer, as readFile answers it", (): Uint8Array => Buffer.from(RIGHT)],
] as const)
  test(`what a fork gets from the package is its own, whatever the app does with ${what}`, async () => {
    const { server, removeAll, get } = await started()
    const buffer = copy()
    server.answer = async () => buffer
    await removeAll()
    const got = await get()
    buffer.fill(0)
    expect(got).toEqual(RIGHT)
  })
/** The tool runs without its file, and the package was asked for its bytes. */
async function askedAgain(bytes: Uint8Array) {
  const made = await started()
  const heard: AbortSignal[] = []
  await made.removeAll()
  made.server.answer = async (signal) => {
    heard.push(signal)
    return bytes
  }
  const got = await made.get().catch(String)
  return { ...made, got, heard }
}
const LEAVES = {
  "the end of the runtime": ({ world }: Awaited<ReturnType<typeof started>>) =>
    world.runtime.dispose(),
  "an uninstall": ({ installed }: Awaited<ReturnType<typeof started>>) => installed.dispose(),
} as const
for (const [end, leave] of Object.entries(LEAVES))
  test(`${end} ends the signal of a source that a fork has asked, also when that has answered long ago`, async () => {
    const asked = await askedAgain(RIGHT)
    expect(asked.got).toEqual(RIGHT)
    expect(asked.heard.map(({ aborted }) => aborted)).toEqual([false])
    await leave(asked)
    expect(asked.heard.map(({ aborted }) => aborted)).toEqual([true])
  })
test("the signal of a source that a fork has asked ends when it has brought other bytes", async () => {
  const { got, heard } = await askedAgain(wasmOf(SIZE, 2))
  expect(got).toContain("is another one now")
  expect(heard.map(({ aborted }) => aborted)).toEqual([true])
})
/** Two packages with the same program, each with its own file and its own way to load it. */
const PATHS = ["/usr/bin/one", "/usr/bin/two"] as const
async function twice() {
  const world = new World(Object.fromEntries(PATHS.map((path) => [path, tell])))
  const prepared = await receiptOfTool()
  const servers = PATHS.map(() => ({ answer: async (): Promise<Uint8Array> => RIGHT, loads: 0 }))
  const packages = PATHS.map((path, at) => {
    const server = servers[at]!
    const source = async (): Promise<Uint8Array> => (server.loads++, server.answer())
    return { name: `package-${at}`, programs: [{ path, source, prepared }] }
  })
  const number = async (): Promise<number> => world.image.vouched.add(await sourceOf(RIGHT), SIZE)
  const begin = async (): Promise<void> => {
    for (const path of PATHS) await world.exit(path)
    world.programBytes.heard(await number(), true, undefined)
  }
  const get = async () => world.programBytes.bytesOf(await number(), signal)
  return { world, servers, packages, begin, get }
}
for (const lost of PATHS)
  for (const isReversed of [false, true])
    test(`${isReversed ? "the second" : "the first"} was installed first, only ${lost} has lost its file, and both go together`, async () => {
      for (const isOneCall of [true, false]) {
        const { world, servers, packages, begin, get } = await twice()
        const { runtime } = world
        const order = isReversed ? packages.toReversed() : packages
        const calls = isOneCall ? [order] : order.map((each) => [each])
        const installed = []
        for (const call of calls) installed.push(await installPrograms(runtime, call))
        await begin()
        await runtime.filesystem.remove(lost)
        await Promise.all(installed.map((each) => each.dispose()))
        for (const path of PATHS) expect(await world.mode(path)).toBeUndefined()
        expect(await get()).toEqual(RIGHT)
        expect(servers.map(({ loads }) => loads)).toEqual([1, 1])
        await endWorlds()
      }
    })
test("a package that has gone is not asked by a fork that still waited for another one", async () => {
  const { world, servers, packages, begin, get } = await twice()
  const { runtime } = world
  await installPrograms(runtime, [packages[0]!])
  const second = await installPrograms(runtime, [packages[1]!])
  await begin()
  for (const path of PATHS) await runtime.filesystem.remove(path)
  const answer = Promise.withResolvers<Uint8Array>()
  servers[0]!.answer = () => answer.promise
  const got = get().catch(String)
  await until(() => servers[0]!.loads === 2)
  await second.dispose()
  answer.reject(new Error("no server"))
  expect(await got).toBe("Error: no server")
  expect(servers.map(({ loads }) => loads)).toEqual([2, 1])
})
test("a load for a fork is given up before the package cleans up", async () => {
  const world = new World(toolBehaviours(tell))
  const { runtime, image, programBytes } = world
  const seen: string[] = []
  let loads = 0
  const source = async (stop: AbortSignal): Promise<Uint8Array> => {
    if (loads++ === 0) return RIGHT
    stop.addEventListener("abort", () => seen.push("given up"))
    return new Promise(() => {})
  }
  const dispose = async (): Promise<void> => void seen.push("cleaned up")
  const [path] = TOOL_PATHS
  const programs = [{ path, source, prepared: await receiptOfTool() }]
  const installed = await installPrograms(runtime, [{ name: "tool", programs, dispose }])
  await world.exit(path)
  const number = image.vouched.add(await sourceOf(RIGHT), SIZE)
  programBytes.heard(number, true, undefined)
  await runtime.filesystem.remove(path)
  const got = programBytes.bytesOf(number, signal).catch(String)
  await until(() => loads === 2)
  await installed.dispose()
  expect(await got).toContain("Program is being uninstalled")
  expect(seen).toEqual(["given up", "cleaned up"])
  await expect(programBytes.bytesOf(number, signal)).rejects.toThrow("no package can bring it")
  expect(loads).toBe(2)
})
test("nothing else of an installation starts while a fork of it still waits for a server that is silent", async () => {
  const [path, other] = PATHS
  const world = new World({ [path]: tell, [other]: tell })
  const { runtime, image, programBytes } = world
  let loads = 0
  const source = async (): Promise<Uint8Array> => (loads++ === 0 ? RIGHT : new Promise(() => {}))
  const programs = [
    { path, source, prepared: await receiptOfTool() },
    { path: other, source: async () => wasmOf(SIZE, 5) },
  ]
  const installed = await installPrograms(runtime, [{ name: "tools", programs }])
  for (const each of PATHS) await world.exit(each)
  const number = image.vouched.add(await sourceOf(RIGHT), SIZE)
  programBytes.heard(number, true, undefined)
  await runtime.filesystem.remove(path)
  const got = programBytes.bytesOf(number, signal).catch(String)
  await until(() => loads === 2)
  const gone = installed.dispose()
  await settle()
  expect(await world.exit(other)).toMatchObject({ kind: "start-failed", error: "ENOENT" })
  await gone
  await got
  expect(loads).toBe(2)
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
      await files.patient(() =>
        files.imageFile(each, crypto.getRandomValues(new Int32Array(SOURCE_WORDS)), 1),
      )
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
