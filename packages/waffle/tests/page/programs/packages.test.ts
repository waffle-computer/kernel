/** Installing packages, all or nothing, and what goes on around their loads and their removal. */
import { afterEach, expect, test } from "bun:test"
import { defineProgramPackage, installPrograms } from "../../../kernel/page/api/catalog.ts"
import { ProgramConflictError, type ProgramPackage } from "../../../kernel/page/types/programs.ts"
import {
  endWorlds,
  failureOf,
  one,
  settle,
  tell,
  Tool,
  TOOL_PATHS,
  toolBehaviours,
  until,
  WASM,
  World,
} from "../../kernel/page/api/catalog/world.ts"

afterEach(endWorlds)

const FAILED = { kind: "start-failed", error: "EIO" }

/** Two programs that belong together. The package's release takes as long as `gate`. */
function family(gate: Promise<void>) {
  const seen = { releases: 0 }
  const pkg = defineProgramPackage({
    name: "family",
    programs: ["one", "two"].map((name) => one(name).programs[0]!),
    dispose: () => {
      seen.releases++
      return gate
    },
  })
  return { pkg, seen }
}
const existing = (world: World, path: string): Promise<boolean> =>
  world.runtime.filesystem.stat(path).then((stat) => stat !== undefined)

test("a new package whose preload fails stays installed, and the next try can work", async () => {
  const world = new World(toolBehaviours(tell))
  const { programs } = world.runtime
  const tool = new Tool({ failures: 1 })
  expect(String(await failureOf(programs.preload(tool.pkg)))).toContain("not available")
  const handle = programs.get("tool")!
  expect([handle.mode, handle.state.kind]).toEqual(["preload", "error"])
  await programs.preload(tool.pkg)
  expect(programs.get("tool")).toBe(handle)
  expect([handle.state.kind, tool.loads, tool.disposals]).toEqual(["loaded", 2, 0])
  expect(world.started).toEqual([])
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("two packages of one call with the same name change nothing, though their paths differ", async () => {
  const world = new World()
  const { programs } = world.runtime
  const other: ProgramPackage = { ...one("other"), name: "same" }
  expect(await failureOf(programs.onDemand(one("same"), other))).toBeInstanceOf(
    ProgramConflictError,
  )
  expect(programs.status()).toEqual([])
  for (const path of ["/bin/same", "/bin/other"]) expect(await world.mode(path)).toBeUndefined()
  await programs.onDemand(other)
  expect(await world.isRunnable("/bin/other")).toBe(true)
})
test("no other part of a package can come while it releases what it has", async () => {
  const gate = Promise.withResolvers<void>()
  const { pkg, seen } = family(gate.promise)
  const world = new World()
  const { programs } = world.runtime
  await programs.onDemand(pkg.pick("one"))
  const gone = programs.get("one")!.remove()
  await until(() => seen.releases > 0)
  const early = await failureOf(programs.onDemand(pkg.pick("two")))
  expect(early).toBeInstanceOf(ProgramConflictError)
  expect(await world.mode("/bin/two")).toBeUndefined()
  gate.resolve()
  await gone
  await programs.onDemand(pkg.pick("two"))
  expect(programs.status().map(({ name }) => name)).toEqual(["two"])
  expect(seen.releases).toBe(1)
})
test("after the end of the runtime a handle does nothing, and the next runtime can have the package", async () => {
  const tool = new Tool()
  const options = { programs: { preload: [tool.pkg] } }
  const first = new World(toolBehaviours(tell), options)
  await first.runtime.programs.ready
  const old = first.runtime.programs.get("tool")!
  await first.runtime.dispose()
  expect([old.state.kind, tool.loads, tool.disposals]).toEqual(["removed", 1, 1])
  expect(await failureOf(old.preload())).toBeInstanceOf(Error)
  const second = new World(toolBehaviours(tell), options)
  expect(await second.print("/bin/tool")).toBe("/bin/tool")
  await old.remove()
  const handle = second.runtime.programs.get("tool")!
  expect([handle.state.kind, tool.loads, tool.disposals]).toEqual(["loaded", 2, 1])
})
test("a call with a wrong path makes no folder for its other programs", async () => {
  const world = new World()
  const good = one("good", { aliases: ["/opt/new/good"] })
  const wrong = one("wrong", { aliases: ["bin/wrong"] })
  expect(await failureOf(installPrograms(world.runtime, [good, wrong]))).toBeInstanceOf(TypeError)
  expect(await existing(world, "/opt")).toBe(false)
})
test("names that start together share a load that fails, and the next one that works", async () => {
  const world = new World(toolBehaviours(tell))
  const gates = [Promise.withResolvers<Uint8Array>(), Promise.withResolvers<Uint8Array>()]
  let loads = 0
  const source = (): Promise<Uint8Array> => gates[loads++]!.promise
  const [path, alias] = TOOL_PATHS
  const programs = [{ path, aliases: [alias], source }]
  await installPrograms(world.runtime, [{ name: "tool", programs }])
  const both = () => Promise.all(TOOL_PATHS.map((each) => world.exit(each)))
  const failing = both()
  await until(() => loads > 0)
  // Long enough for the second one to ask too.
  await settle()
  gates[0]!.reject(new Error("the source is not available"))
  for (const exit of await failing) expect(exit).toMatchObject(FAILED)
  expect(loads).toBe(1)
  const working = both()
  await until(() => loads > 1)
  await settle()
  gates[1]!.resolve(WASM)
  for (const exit of await working) expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(loads).toBe(2)
})
test("a source that throws at once fails that start, and is asked again by the next", async () => {
  const world = new World({ "/bin/tool": tell })
  let loads = 0
  const source = (): Promise<Uint8Array> => {
    if (loads++ === 0) throw new Error("not now")
    return Promise.resolve(WASM)
  }
  await installPrograms(world.runtime, [one("tool", { source })])
  expect(await world.exit("/bin/tool")).toMatchObject(FAILED)
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect(loads).toBe(2)
})
test("a start that is killed while it waits leaves the load to another one that waits too", async () => {
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ gate: gate.promise })
  const world = new World(toolBehaviours(tell))
  await installPrograms(world.runtime, [tool.pkg])
  const killed = world.runtime.spawn("/bin/tool")
  await until(() => tool.loads > 0)
  const other = world.print("/usr/bin/tool")
  await settle()
  const { exit, stopRequested } = await killed.kill()
  expect(exit === null || exit.kind === "signaled").toBe(true)
  expect(stopRequested).toBe("kill")
  gate.resolve()
  expect(await other).toBe("/usr/bin/tool")
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect([tool.loads, world.started]).toEqual([1, ["/usr/bin/tool", "/bin/tool"]])
})
test.each(["kill", "deadline"])(
  "a %s while a program loads ends its command, and its terminal and input are free",
  async (how) => {
    const gate = Promise.withResolvers<void>()
    const tool = new Tool({ gate: gate.promise })
    const world = new World({ ...toolBehaviours(tell), "/bin/other": async () => 7 })
    const { runtime } = world
    await runtime.programs.onDemand(tool.pkg, one("other"))
    const terminal = runtime.openTerminal()
    const cancels: unknown[] = []
    const stdin = new ReadableStream<Uint8Array>({ cancel: (why) => void cancels.push(why) })
    // Its time is over before the load, which waits for the test.
    const deadline = how === "deadline" ? { deadlineMs: 50 } : {}
    const command = runtime.spawn("/bin/tool", [], { terminal, stdin, ...deadline })
    await until(() => tool.loads > 0)
    const { exit, stopRequested } = await (how === "kill" ? command.kill() : command.result)
    expect(exit === null || exit.kind === "signaled").toBe(true)
    expect([stopRequested, world.started]).toEqual([how, []])
    expect([cancels.length, stdin.locked]).toEqual([1, true])
    // The terminal would be busy if the first command still had it.
    const next = await runtime.run("/bin/other", [], { terminal })
    expect(next.exit).toMatchObject({ kind: "exited", code: 7 })
    gate.resolve()
    await runtime.programs.preload("tool")
    expect(tool.loads).toBe(1)
  },
)
// The page looks whose file it is and removes it in two steps, so it takes away what somebody puts there in between.
test.failing("a file that somebody puts in a program's place just as it is removed stays", async () => {
  const world = new World()
  const { files, runtime } = world
  const installation = await installPrograms(runtime, [one("tool")])
  await runtime.filesystem.writeFile("/tmp/mine", "mine")
  const { unlink } = files
  let isMoved = false
  files.unlink = (from, path) => {
    if (path === "/bin/tool" && !isMoved) {
      isMoved = true
      files.rename(from, "/tmp/mine", from, path)
    }
    return unlink.call(files, from, path)
  }
  await installation.dispose()
  files.unlink = unlink
  // Otherwise this says nothing, and must not count as the failure that is known.
  if (!isMoved) return
  expect(await runtime.filesystem.readText("/bin/tool")).toBe("mine")
})
