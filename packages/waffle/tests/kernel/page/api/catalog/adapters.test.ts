/** Programs that bring JavaScript along: which files get their adapter, and when. A Worker would ask the table in `image`. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { NO_ADAPTER } from "../../../../../kernel/late/adapted.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import {
  type ConnectedProgram,
  ProgramConflictError,
  type ProgramDefinition,
} from "../../../../../kernel/page/types/programs.ts"
import { PathRows } from "../../../core/path-rows.ts"
import { newStat, Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { versionOf } from "../../../../../kernel/worker/task/program-facts.ts"
import { chooseForFile } from "../../../scene.ts"
import {
  bytesOf,
  endWorlds,
  failureOf,
  hearFiles,
  one,
  tell,
  TOOL_PATHS,
  until,
  WASM,
  wasmOf,
  World,
} from "./world.ts"

await chooseForFile(afterAll)

afterEach(endWorlds)

type WithBytes = Exclude<ProgramDefinition, { script: object }>
const [URL_OF_BUN, URL_OF_BASH] = ["https://site.example/bun.js", "https://site.example/bash.js"]
const TOOL = "/bin/tool"
const [FIRST, SECOND, THIRD] = [1, 2, 3]
/** Longer than a message needs. */
const SETTLE_MS = 5
const REFUSED = { kind: "start-failed", error: "EIO" }

/** A page with two adapters. */
function open(...paths: string[]): World {
  const programs = Object.fromEntries(paths.concat(TOOL_PATHS).map((path) => [path, tell]))
  const world = new World(programs)
  world.runtime.registerAdapter("bun", URL_OF_BUN)
  world.runtime.registerAdapter("bash", new URL(URL_OF_BASH))
  return world
}
const register = (world: World, more: Partial<WithBytes> = {}): (() => void) =>
  world.runtime.registerProgram(TOOL, { adapter: "bun", source: WASM, ...more })
/** The path is free a moment after its last program is released. */
async function registerAgain(world: World, more: Partial<WithBytes> = {}): Promise<() => void> {
  let release: (() => void) | undefined
  await until(() => {
    try {
      release = register(world, more)
      return true
    } catch (error) {
      if (error instanceof ProgramConflictError) return false
      throw error
    }
  })
  return release!
}
/** Observe the actual fill step, before it can change the file. */
function beforeFill({ files }: World, inspect: () => number | void): void {
  const inRust = files.inRust!
  const fill = inRust.fill.bind(inRust)
  inRust.fill = (...given) => inspect() ?? fill(...given)
}

/** The number of the adapter of what a path leads to. */
function adapterOf({ beside, image }: World, path: string): number {
  const stat = new PathRows(beside.world).look(path, true)
  return image.adapted.of({ ...stat, version: versionOf(stat) })
}

test("a name is for one adapter until it is released, and its release harms no other one", () => {
  const { runtime } = new World()
  const release = runtime.registerAdapter("bun", URL_OF_BUN)
  expect(() => runtime.registerAdapter("bun", URL_OF_BASH)).toThrow("already registered: bun")
  release()
  runtime.registerAdapter("bun", URL_OF_BASH)
  release()
  expect(() => runtime.registerAdapter("bun", URL_OF_BUN)).toThrow("already registered: bun")
})
test("an adapter needs a name and an address, and a program one that is there", async () => {
  const world = new World()
  const { runtime } = world
  expect(() => runtime.registerAdapter("", URL_OF_BUN)).toThrow(TypeError)
  expect(() => runtime.registerAdapter("bun", "no address")).toThrow(TypeError)
  const launcher = (() => {}) as unknown as string
  expect(() => runtime.registerAdapter("bun", launcher)).toThrow("needs the address of its module")
  expect(() => register(world)).toThrow("Unknown adapter: bun")
  // So the name is free.
  expect(await world.mode(TOOL)).toBeUndefined()
  runtime.registerAdapter("bun", URL_OF_BUN)
  register(world)
  await runtime.dispose()
  expect(() => runtime.registerAdapter("bash", URL_OF_BASH)).toThrow()
})
test("a program's file has its adapter before it has its contents", async () => {
  const world = open()
  register(world)
  const seen: number[] = []
  beforeFill(world, () => {
    seen.push(adapterOf(world, TOOL))
  })
  expect(await world.print(TOOL)).toBe(TOOL)
  // The page and the Worker may both bring them.
  expect(new Set(seen)).toEqual(new Set([FIRST]))
  expect(adapterOf(world, TOOL)).toBe(FIRST)
  expect(world.lanes.adapters).toEqual([{ name: "bun", url: URL_OF_BUN }])
})
test("nobody could know the program by what its file awaits", async () => {
  const world = open()
  const awaited: Int32Array[] = []
  hearFiles(world.files, (source) => awaited.push(source.slice()))
  register(world)
  await world.exit(TOOL)
  const hash = await sourceOf(WASM)
  expect(awaited.length).toBeGreaterThan(1)
  for (const source of awaited) expect(source).not.toEqual(hash)
})
test("two programs with the same bytes each have their own adapter", async () => {
  const world = open("/bin/other")
  register(world)
  world.runtime.registerProgram("/bin/other", { adapter: "bash", source: WASM })
  world.runtime.registerProgram("/bin/plain", { source: WASM })
  for (const path of [TOOL, "/bin/other"]) await world.exit(path)
  expect([TOOL, "/bin/other", "/bin/plain"].map((path) => adapterOf(world, path))).toEqual([
    FIRST,
    SECOND,
    NO_ADAPTER,
  ])
})
test("links lead to the adapter, and a copy or new contents have none", async () => {
  const world = open()
  const { beside, runtime } = world
  register(world)
  await world.exit(TOOL)
  beside.root.symlink(TOOL, "/tmp/symbolic")
  expect(beside.root.link(TOOL, "/tmp/hard")).toBe(0)
  await runtime.filesystem.writeFile("/tmp/copy", wasmOf(20), { mode: 0o755 })
  const paths = ["/tmp/symbolic", "/tmp/hard", "/tmp/copy"]
  expect(paths.map((path) => adapterOf(world, path))).toEqual([FIRST, FIRST, NO_ADAPTER])
  // The same bytes, but no longer those that the page put there.
  await runtime.filesystem.writeFile("/tmp/hard", WASM)
  const all = paths.concat(TOOL)
  expect(all.map((path) => adapterOf(world, path))).toEqual(all.map(() => NO_ADAPTER))
})
test("a file that takes the program's name gets no adapter, and the program keeps its own elsewhere", async () => {
  const world = open()
  const { beside, runtime } = world
  register(world)
  await world.exit(TOOL)
  await runtime.filesystem.writeFile("/tmp/other", WASM, { mode: 0o755 })
  expect(beside.root.rename(TOOL, "/tmp/moved")).toBe(0)
  expect(beside.root.rename("/tmp/other", TOOL)).toBe(0)
  expect([TOOL, "/tmp/moved"].map((path) => adapterOf(world, path))).toEqual([NO_ADAPTER, FIRST])
})
test("the release of a program takes its adapter back, also under another name", async () => {
  const world = open()
  const release = register(world)
  await world.exit(TOOL)
  expect(world.beside.root.link(TOOL, "/tmp/hard")).toBe(0)
  release()
  await until(async () => (await world.mode(TOOL)) === undefined)
  await until(() => adapterOf(world, "/tmp/hard") === NO_ADAPTER)
  // And it can be registered again, with another one.
  await registerAgain(world, { adapter: "bash" })
  expect(await world.print(TOOL)).toBe(TOOL)
  expect([TOOL, "/tmp/hard"].map((path) => adapterOf(world, path))).toEqual([SECOND, NO_ADAPTER])
})
test("a program whose file was written to gets its adapter back when the page deletes the file and registers it again", async () => {
  const world = open()
  const { filesystem } = world.runtime
  const release = register(world)
  await world.exit(TOOL)
  await filesystem.writeFile(TOOL, bytesOf("#!/bin/sh\n"))
  release()
  // The file is not the page's any more, so it stays where it is.
  const heard: unknown[] = []
  const onLoad: ProgramDefinition["onLoad"] = (state) =>
    state.kind === "error" && heard.push(state.error)
  const releaseAgain = await registerAgain(world, { onLoad })
  await until(() => heard.length > 0)
  expect(heard[0]).toBeInstanceOf(ProgramConflictError)
  expect(adapterOf(world, TOOL)).toBe(NO_ADAPTER)
  releaseAgain()
  await filesystem.remove(TOOL)
  await registerAgain(world)
  expect(await world.print(TOOL)).toBe(TOOL)
  expect(adapterOf(world, TOOL)).toBe(FIRST)
})
test("the release of an adapter leaves the programs that have it as they are", async () => {
  const world = new World({ [TOOL]: tell })
  const release = world.runtime.registerAdapter("bun", URL_OF_BUN)
  register(world)
  release()
  expect(await world.print(TOOL)).toBe(TOOL)
  expect(world.lanes.adapters).toEqual([{ name: "bun", url: URL_OF_BUN }])
})
test("a load that fails after its file had the adapter leaves one that counts", async () => {
  const world = open()
  const seen: number[] = []
  beforeFill(world, () => {
    seen.push(adapterOf(world, TOOL))
    if (seen.length === 1) return -StoreErrno.IO
  })
  register(world)
  expect(await world.exit(TOOL)).toMatchObject(REFUSED)
  expect(await world.print(TOOL)).toBe(TOOL)
  expect(seen.slice(0, 2)).toEqual([FIRST, FIRST])
  expect(adapterOf(world, TOOL)).toBe(FIRST)
})
test("without the Worker that starts them, such a program can't be loaded, and the next start tries again", async () => {
  const world = open()
  const kinds: string[] = []
  world.lanes.failure = new Error("the browser gives no Worker")
  register(world, { onLoad: ({ kind }) => void kinds.push(kind) })
  expect(await world.exit(TOOL)).toMatchObject({ kind: "start-failed" })
  expect(adapterOf(world, TOOL)).toBe(NO_ADAPTER)
  world.lanes.failure = undefined
  expect(await world.print(TOOL)).toBe(TOOL)
  expect(kinds).toEqual(["preparing", "error", "preparing", "loaded"])
})
test("when that Worker can't start, nobody waits for bytes that never come", async () => {
  const world = open()
  const failure = new Error("the server has no file for it")
  const given: AbortSignal[] = []
  world.lanes.failure = failure
  const source = (signal: AbortSignal): Promise<Uint8Array> => {
    given.push(signal)
    return given.length > 1 ? Promise.resolve(WASM) : new Promise(() => {})
  }
  const release = register(world, { source })
  expect(await world.exit(TOOL)).toMatchObject({ kind: "start-failed" })
  expect(given.map(({ reason }) => reason)).toEqual([failure])
  world.lanes.failure = undefined
  expect(await world.print(TOOL)).toBe(TOOL)
  expect(given.map(({ aborted }) => aborted)).toEqual([true, false])
  release()
  await until(() => given[1]!.aborted)
})
test("a program without an adapter asks for no such Worker", async () => {
  const world = open("/bin/plain")
  await installPrograms(world.runtime, [one("plain")])
  register(world, { adapter: undefined })
  await world.exit(TOOL)
  await world.exit("/bin/plain")
  expect(world.lanes.asked).toBe(0)
})
test("a script can't have one, and a program can't when there is no room for it", async () => {
  const world = open()
  const heard: unknown[] = []
  const onLoad: ProgramDefinition["onLoad"] = (state) =>
    state.kind === "error" && heard.push(String(state.error))
  const script = { interpreter: TOOL, prepare: async () => {} }
  // @ts-expect-error it has the one of its interpreter
  expect(() => world.runtime.registerProgram("/bin/script", { adapter: "bun", script })).toThrow()
  const release = register(world, { source: bytesOf("#!/bin/sh\n"), onLoad })
  expect(await world.exit(TOOL)).toMatchObject(REFUSED)
  release()
  const { times } = newStat()
  for (let ino = 1; world.image.adapted.add({ volume: 9, ino, times }, FIRST); ino++);
  await registerAgain(world, { onLoad })
  expect(await world.exit(TOOL)).toMatchObject(REFUSED)
  expect(heard.map((text) => /script|one more/.exec(String(text))?.[0])).toEqual([
    "script",
    "one more",
  ])
})
/** A program that has started with an adapter, and the end of the port that it has. */
function connected(pid: number) {
  const { port1: port, port2: its } = new MessageChannel()
  const ending = new AbortController()
  const names = { pid, parentPid: 1, process: Symbol("its"), parent: Symbol("the page's") }
  const program: ConnectedProgram = { ...names, port, ended: ending.signal, kill() {} }
  return { program, its, end: () => ending.abort() }
}
test("a page hears of its programs, and what they send, until it disposes the runtime", async () => {
  const { runtime, lanes } = new World({ [TOOL]: tell })
  const heard: unknown[] = []
  const connect = ({ pid, port }: ConnectedProgram): void => {
    heard.push(pid)
    port.onmessage = ({ data }) => heard.push(data)
  }
  runtime.registerAdapter("bun", URL_OF_BUN, { connect })
  runtime.registerProgram(TOOL, { adapter: "bun", source: WASM })
  await runtime.run(TOOL)
  const tellOf = (program: ConnectedProgram): void => lanes.adapters[0]!.connect!(program)
  const [over, running, late] = [connected(FIRST), connected(SECOND), connected(THIRD)]
  tellOf(over.program)
  tellOf(running.program)
  over.end()
  over.its.postMessage("sent before its end")
  running.its.postMessage("sent before the page's end")
  const isOver = runtime.dispose()
  tellOf(late.program)
  await isOver
  await Bun.sleep(SETTLE_MS)
  expect(heard).toEqual([FIRST, SECOND, "sent before its end"])
  over.program.port.close()
  late.program.port.close()
})

test("a Response returned after the adapter failed has its body cancelled", async () => {
  const world = open(TOOL)
  const late = Promise.withResolvers<Response>()
  const asked = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  world.lanes.failure = new Error("no Worker")
  register(world, {
    adapter: "bun",
    source: () => {
      asked.resolve()
      return late.promise
    },
  })
  const exit = world.exit(TOOL)
  await asked.promise
  expect(await exit).toMatchObject(REFUSED)
  late.resolve(new Response(new ReadableStream({ cancel: () => cancelled.resolve() })))
  await cancelled.promise
})

const ALIAS = "/bin/alias"
const OTHER = "/bin/other"
test.each([TOOL, ALIAS, OTHER])("an adapter package rolls back a collision at %s", async (path) => {
  const world = open(ALIAS, OTHER)
  const { runtime } = world
  await runtime.filesystem.writeFile(path, "mine")
  const source = () => WASM
  const programs = [
    { path: TOOL, aliases: [ALIAS], source, adapter: "bun", preload: true },
    { path: OTHER, source },
  ]
  let releases = 0
  const pkg = { name: "tools", programs, dispose: async () => void releases++ }
  const heard: unknown[] = []
  const failed = await failureOf(installPrograms(runtime, [pkg], {
    onLoad: (_, state) => state.kind === "error" && heard.push(state.error),
  }))
  expect(failed).toBeInstanceOf(ProgramConflictError)
  expect(failed).toMatchObject({ path })
  expect(await runtime.filesystem.readText(path)).toBe("mine")
  for (const other of [TOOL, ALIAS, OTHER].filter((name) => name !== path))
    expect(await world.mode(other)).toBeUndefined()
  expect([runtime.programs.path, releases, world.lanes.asked]).toEqual([[], 1, 0])
  expect(heard).toEqual([failed])
  await runtime.filesystem.remove(path)
  const installed = await installPrograms(runtime, [pkg])
  expect(await world.print(ALIAS)).toBe(ALIAS)
  expect(adapterOf(world, ALIAS)).toBe(FIRST)
  await installed.dispose()
})
