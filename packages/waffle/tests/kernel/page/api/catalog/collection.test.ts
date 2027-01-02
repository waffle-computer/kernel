/** `runtime.programs`, the option of the same name, and single programs. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { defineProgramPackage, installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import {
  ProgramConflictError,
  type InstallProgramsOptions,
  type PackageProgram,
  type ProgramHandle,
  type ProgramLoadState,
  type ProgramPackage,
} from "../../../../../kernel/page/types/programs.ts"
import {
  bytesOf,
  endWorlds,
  failureOf,
  hearFiles,
  one,
  receiptFor,
  settle,
  tell,
  Tool,
  TOOL_PATHS,
  toolBehaviours,
  until,
  WASM,
  wasmOf,
  World,
} from "./world.ts"
import type { Behaviour } from "../fake-worker.ts"
import { MAX_PROGRAMS, NONE } from "../../../../../kernel/tables/layout.ts"
import { SOURCE_WORDS } from "../../../../../kernel/tables/files.ts"
import { WAFFLIFY_REVISION } from "../../../../../core/wasi/prepared-receipt.ts"
import { isSameSource, sourceOf } from "../../../../../kernel/late/source.ts"
import { withSection } from "../../../../../kernel/worker/pack.ts"
import { PACK_VERSION, sectionOf } from "../../../../../kernel/worker/packed.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endWorlds)

const NOT_THERE = { kind: "start-failed", error: "ENOENT" }

test("a runtime has no programs of its own, and an unknown name fails", async () => {
  const { runtime } = new World()
  await runtime.programs.ready
  expect(runtime.programs.status()).toEqual([])
  expect(runtime.programs.path).toEqual([])
  expect(runtime.programs.get("tool")).toBeUndefined()
  expect(String(await failureOf(runtime.programs.preload("tool")))).toContain("not installed")
})
test("the first command finds the programs of the options without waiting for `ready`", async () => {
  const tool = new Tool()
  const world = new World(toolBehaviours(tell), { programs: { onDemand: [tool.pkg] } })
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  const { programs } = world.runtime
  const handle = programs.get("tool")!
  expect(handle).toMatchObject({ name: "tool", path: "/usr/bin/tool", aliases: ["/bin/tool"] })
  expect(programs.get("/bin/tool")).toBe(handle)
  expect(Array.from(programs)).toEqual([handle])
  const seen: ProgramHandle[] = []
  programs.forEach((each) => seen.push(each))
  expect(seen).toEqual([handle])
})
test("a command given at once waits until the last program of the options has its file", async () => {
  const many = Array.from({ length: 50 }, (_, at) => one(`other-${at}`))
  const onDemand = many.concat(new Tool().pkg)
  const world = new World(toolBehaviours(tell), { programs: { onDemand } })
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("a file in the way takes back all programs of the call", async () => {
  const world = new World()
  const { programs, filesystem } = world.runtime
  await filesystem.writeFile("/bin/tool", "mine")
  const tool = new Tool()
  const failure = await failureOf(programs.onDemand(one("first"), tool.pkg))
  expect(failure).toBeInstanceOf(ProgramConflictError)
  expect(programs.status()).toEqual([])
  expect(await world.mode("/bin/first")).toBeUndefined()
  expect(tool.disposals).toBe(1)
})
test("a computed file conflicts with a program and rolls back the other files", async () => {
  const world = new World()
  const { programs, filesystem } = world.runtime
  const path = "/proc/uptime"
  await world.runtime.mounts.mount({ at: "/proc", type: "procfs", createMountPoint: true })
  const install = programs.onDemand(one("first"), one("uptime", { path }))
  expect(await failureOf(install)).toBeInstanceOf(ProgramConflictError)
  expect(programs.status()).toEqual([])
  expect(await world.mode("/bin/first")).toBeUndefined()
  expect((await filesystem.readText(path))?.length).toBeGreaterThan(0)
})
test("a handle tells what is wanted and what is", async () => {
  const tool = new Tool()
  const world = new World(toolBehaviours(tell), { programs: { onDemand: [tool.pkg] } })
  const { programs } = world.runtime
  await programs.ready
  const handle = programs.get("tool")!
  expect([handle.mode, handle.state.kind]).toEqual(["onDemand", "registered"])
  await world.exit("/bin/tool")
  expect([handle.mode, handle.state.kind]).toEqual(["onDemand", "loaded"])
  await handle.preload()
  expect(handle.mode).toBe("preload")
  await programs.onDemand(tool.pkg)
  expect([handle.mode, handle.state.kind]).toEqual(["onDemand", "loaded"])
  expect(tool.loads).toBe(1)
})
test("`ready` waits for preloads, and all who want the program share the load", async () => {
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ gate: gate.promise })
  const world = new World(toolBehaviours(tell), { programs: { preload: [tool.pkg] } })
  const { programs } = world.runtime
  let isReady = false
  void programs.ready.then(() => (isReady = true))
  await until(() => tool.loads > 0)
  const handle = programs.get("tool")!
  expect(handle.state.kind).toBe("preparing")
  const all = [programs.preload("tool"), handle.preload(), world.exit("/bin/tool")]
  await settle()
  expect(isReady).toBe(false)
  gate.resolve()
  await Promise.all(all)
  await programs.ready
  expect(handle.state.kind).toBe("loaded")
  expect(tool.loads).toBe(1)
})
test("a preload that fails can be tried again, and commands go on", async () => {
  const tool = new Tool({ failures: 1 })
  const other = one("other")
  const options = { programs: { preload: [tool.pkg], onDemand: [other] } }
  const world = new World({ ...toolBehaviours(tell), "/bin/other": tell }, options)
  const { programs } = world.runtime
  expect(String(await failureOf(programs.ready))).toContain("not available")
  expect(programs.get("tool")!.state).toMatchObject({ kind: "error" })
  expect(await world.print("/bin/other")).toBe("/bin/other")
  await programs.preload(tool.pkg, "tool")
  expect(programs.get("tool")!.state.kind).toBe("loaded")
  expect([tool.loads, programs.status().length]).toEqual([2, 2])
})
test("an option that can't be installed fails `ready`, and commands go on", async () => {
  const world = new World(
    { "/bin/other": tell },
    { programs: { onDemand: [one("same"), { ...one("same"), name: "another" }] } },
  )
  expect(await failureOf(world.runtime.programs.ready)).toBeInstanceOf(ProgramConflictError)
  expect(world.runtime.programs.status()).toEqual([])
  await world.runtime.programs.onDemand(one("other"))
  expect(await world.print("/bin/other")).toBe("/bin/other")
})
test("parts of a package belong together, and the last one releases it", async () => {
  const world = new World()
  const { programs } = world.runtime
  let releases = 0
  const family = defineProgramPackage({
    name: "family",
    programs: [one("one").programs[0]!, one("two").programs[0]!],
    dispose: async () => void releases++,
  })
  const all = defineProgramPackage({
    name: "all",
    programs: family.programs,
    packages: [family],
  })
  await programs.onDemand(family.pick("one"), family.pick("/bin/one"))
  expect(programs.status()).toHaveLength(1)
  await programs.onDemand(all)
  expect(programs.status()).toHaveLength(2)
  expect(() => family.pick("missing")).toThrow("Unknown program")
  await programs.get("one")!.remove()
  expect(releases).toBe(0)
  await programs.get("two")!.remove()
  expect(releases).toBe(1)
  expect(programs.status()).toEqual([])
})
test("another program with the same path, or package with the same name, changes nothing", async () => {
  const world = new World()
  const { programs } = world.runtime
  const tool = new Tool()
  await programs.onDemand(tool.pkg)
  const others: readonly ProgramPackage[] = [
    one("tool"),
    { ...tool.pkg, programs: tool.pkg.programs.map((program) => ({ ...program })) },
    { ...one("fresh"), name: "tool" },
  ]
  for (const other of others) {
    const failure = await failureOf(programs.onDemand(one("new"), other))
    expect(failure).toBeInstanceOf(ProgramConflictError)
    expect(await world.mode("/bin/new")).toBeUndefined()
  }
  expect(programs.status()).toHaveLength(1)
})
test("nothing brings a program back that is removed while it loads", async () => {
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ gate: gate.promise })
  const world = new World(toolBehaviours(tell))
  const { programs } = world.runtime
  await programs.onDemand(tool.pkg)
  const old = programs.get("tool")!
  const loading = failureOf(old.preload())
  await until(() => tool.loads > 0)
  await old.remove()
  expect(await loading).toBeInstanceOf(Error)
  gate.resolve()
  await settle()
  expect([old.state.kind, tool.disposals]).toEqual(["removed", 1])
  expect(await world.mode("/bin/tool")).toBeUndefined()
  await programs.onDemand(tool.pkg)
  expect(programs.get("tool")).not.toBe(old)
  expect(await failureOf(old.preload())).toBeInstanceOf(Error)
  await old.remove()
  expect(await world.isRunnable("/bin/tool")).toBe(true)
})
test("a package's name stays taken while it releases what it has", async () => {
  const world = new World()
  const { programs } = world.runtime
  const gate = Promise.withResolvers<void>()
  let hasBegun = false
  const dispose = async (): Promise<void> => {
    hasBegun = true
    await gate.promise
  }
  const pkg = { ...one("tool"), dispose }
  await programs.onDemand(pkg)
  const gone = programs.get("tool")!.remove()
  await until(() => hasBegun)
  expect(await failureOf(programs.onDemand(pkg))).toBeInstanceOf(ProgramConflictError)
  gate.resolve()
  await gone
  await programs.onDemand(pkg)
})
test("the end of the runtime removes its programs, and packages release files that are still there", async () => {
  const world = new World()
  const { runtime } = world
  let text: string | undefined
  const dispose = async (): Promise<void> => {
    text = await runtime.filesystem.readText("/tmp/data")
  }
  await runtime.filesystem.writeFile("/tmp/data", "data")
  await runtime.programs.onDemand({ ...one("tool"), dispose })
  await runtime.dispose()
  expect(text).toBe("data")
  expect(runtime.programs.status()).toEqual([])
  expect(String(await failureOf(runtime.programs.onDemand(one("late"))))).toContain("disposed")
})
test("a runtime in another object has the same programs", async () => {
  const world = new World()
  const wrapped = Object.create(world.runtime) as typeof world.runtime
  await installPrograms(wrapped, [one("tool")])
  expect(await world.isRunnable("/bin/tool")).toBe(true)
})

// Scripts

const echo = one("echo")
const script = (name: string, interpreter: string, source: () => Promise<string>) =>
  ({ name, programs: [{ path: `/bin/${name}`, script: { interpreter, source } }] }) as const

test("a script gets its first line, and its preload loads what runs it", async () => {
  const world = new World({ "/bin/echo": tell })
  const { programs, filesystem } = world.runtime
  await programs.onDemand(
    echo,
    script("inner", "/bin/echo", async () => "inner\n"),
    script("outer", "/bin/inner", async () => "outer\n"),
  )
  await programs.preload("outer")
  for (const { state } of programs) expect(state.kind).toBe("loaded")
  expect(await filesystem.readText("/bin/outer")).toBe("#!/bin/inner\nouter\n")
  expect(await world.print("/bin/outer", ["a"])).toBe("/bin/echo /bin/inner /bin/outer a")
})
test("a script without a preload brings what runs it when it starts", async () => {
  const world = new World({ "/bin/echo": tell })
  const { programs } = world.runtime
  await programs.onDemand(
    echo,
    script("tool", "/bin/echo", async () => ""),
  )
  expect(await world.print("/bin/tool")).toBe("/bin/echo /bin/tool")
})
test("a script whose text can't be had fails its preload, and what runs it loads all the same", async () => {
  const world = new World()
  const { programs } = world.runtime
  const failing = script("tool", "/bin/echo", () => Promise.reject(new Error("no text")))
  await programs.onDemand(echo, failing)
  expect(String(await failureOf(programs.preload("tool")))).toContain("no text")
  expect(programs.get("tool")!.state.kind).toBe("error")
  expect(programs.get("echo")!.state.kind).toBe("loaded")
})
test("a preload tells when somebody has replaced the file, and leaves that one alone", async () => {
  const world = new World()
  const { programs, filesystem } = world.runtime
  await programs.onDemand(
    echo,
    script("tool", "/bin/echo", async () => "text"),
  )
  await world.replace("/bin/tool", "mine")
  expect(await failureOf(programs.preload("tool"))).toBeInstanceOf(ProgramConflictError)
  await programs.get("tool")!.remove()
  expect(await filesystem.readText("/bin/tool")).toBe("mine")
})
test("a preload tells of a replaced file also when another path of the program still works", async () => {
  const world = new World(toolBehaviours(tell))
  const { programs } = world.runtime
  await programs.onDemand(new Tool().pkg)
  await world.replace("/usr/bin/tool", "mine")
  expect(await failureOf(programs.preload("tool"))).toBeInstanceOf(ProgramConflictError)
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("a script is in use while its interpreter runs it", async () => {
  const world = new World({ "/bin/echo": ({ sleep }) => sleep() })
  const { programs } = world.runtime
  await programs.onDemand(
    echo,
    script("tool", "/bin/echo", async () => ""),
  )
  const running = world.runtime.spawn("/bin/tool")
  await until(() => world.started.length > 0)
  let isGone = false
  const gone = programs
    .get("tool")!
    .remove()
    .then(() => (isGone = true))
  await settle()
  expect(isGone).toBe(false)
  await running.kill()
  await gone
})
test("each path of a program keeps the mode that somebody gives it", async () => {
  const world = new World(toolBehaviours(tell))
  await installPrograms(world.runtime, [new Tool().pkg])
  const { root } = world.beside
  expect(root.chmod("/usr/bin/tool", 0o711)).toBe(0)
  expect(root.chmod("/bin/tool", 0o644)).toBe(0)
  expect(await world.exit("/bin/tool")).toMatchObject({ error: "EACCES" })
  expect(await world.exit("/usr/bin/tool")).toMatchObject({ code: 0 })
  expect(await Promise.all(TOOL_PATHS.map((path) => world.mode(path)))).toEqual([0o711, 0o644])
})

// Single programs

function installOne(
  world: World,
  path: string,
  program: {
    preload?: boolean
    source: NonNullable<PackageProgram["source"]>
  },
  onLoad?: InstallProgramsOptions["onLoad"],
) {
  return installPrograms(world.runtime, [{ name: path, programs: [{ path, ...program }] }], {
    onLoad,
  })
}

test("a registered program is there for the next command, until it is released", async () => {
  const world = new World({ "/bin/tool": tell })
  const kinds: string[] = []
  const { dispose } = await installOne(
    world,
    "/bin/tool",
    {
      source: async () => WASM,
    },
    (_, { kind }) => void kinds.push(kind),
  )
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect(kinds).toEqual(["preparing", "loaded"])
  expect(world.runtime.programs.path).toEqual(["/bin"])
  expect(await failureOf(installOne(world, "/bin/tool", { source: WASM }))).toBeInstanceOf(
    ProgramConflictError,
  )
  await dispose()
  await dispose()
  await until(async () => (await world.mode("/bin/tool")) === undefined)
  expect(await world.exit("/bin/tool")).toMatchObject(NOT_THERE)
})
test("a registered program that finds another file tells its listener", async () => {
  const world = new World()
  await world.runtime.filesystem.writeFile("/bin/tool", "mine")
  const heard = Promise.withResolvers<unknown>()
  const failed = await failureOf(
    installOne(
      world,
      "/bin/tool",
      { source: WASM },
      (_, state) => state.kind === "error" && heard.resolve(state.error),
    ),
  )
  expect(await heard.promise).toBe(failed)
  expect(await heard.promise).toBeInstanceOf(ProgramConflictError)
  expect(await world.runtime.filesystem.readText("/bin/tool")).toBe("mine")
})
test("a registered program is loaded and compiled before anybody starts it, if the page wants that", async () => {
  const world = new World({ "/bin/early": tell, "/bin/late": tell })
  const kinds: string[] = []
  const onLoad = (_: PackageProgram, { kind }: { kind: string }): void => void kinds.push(kind)
  let loads = 0
  const source = async (): Promise<Uint8Array> => (loads++, WASM)
  await installOne(world, "/bin/late", { source: () => expect.unreachable("nobody wants it") })
  await installOne(world, "/bin/early", { source, preload: true }, onLoad)
  await until(() => world.compiled.length > 0)
  expect(world.compiled).toEqual(["/bin/early"])
  expect(kinds).toEqual(["preparing", "loaded"])
  expect(world.started).toEqual([])
  expect(await world.print("/bin/early")).toBe("/bin/early")
  expect(loads).toBe(1)
})
test("a program that is loaded ahead is not even asked for before the first command has said something", async () => {
  const mayTalk = Promise.withResolvers<void>()
  const first: Behaviour = async ({ write }) => {
    await mayTalk.promise
    await write(1, "$ ")
    return 0
  }
  const kinds: string[] = []
  const loaded: string[] = []
  let before: readonly string[] = []
  const runs: Behaviour = async (program) => {
    before = kinds.slice()
    return tell(program)
  }
  const world = new World({ "/bin/first": first, "/bin/early": tell, "/bin/runs": runs })
  const early = async (name: string): Promise<void> => {
    const source = async (): Promise<Uint8Array> => (loaded.push(name), WASM)
    const onLoad = (_: PackageProgram, { kind }: { kind: string }): void =>
      void kinds.push(`${name} ${kind}`)
    await installOne(world, `/bin/${name}`, { source, preload: true }, onLoad)
  }
  await installOne(world, "/bin/first", { source: WASM })
  const command = world.print("/bin/first")
  await early("early")
  await early("runs")
  await world.runtime.programs.ready
  await settle()
  expect([loaded, kinds]).toEqual([[], []])
  // Whoever starts one of them doesn't wait for the first command.
  expect(await world.print("/bin/runs")).toBe("/bin/runs")
  expect(before).toEqual(["runs preparing", "runs loaded"])
  await until(() => world.compiled.includes("/bin/early"))
  mayTalk.resolve()
  expect(await command).toBe("$ ")
})
test("a program that is released before its turn is not loaded, nor is the next one at its path", async () => {
  const mayTalk = Promise.withResolvers<void>()
  const first: Behaviour = async ({ write }) => {
    await mayTalk.promise
    await write(1, "$ ")
    return 0
  }
  const world = new World({ "/bin/first": first })
  const loaded: string[] = []
  const from = (name: string) => async (): Promise<Uint8Array> => (loaded.push(name), WASM)
  await installOne(world, "/bin/first", { source: WASM })
  const command = world.print("/bin/first")
  const { dispose } = await installOne(world, "/bin/tool", {
    source: from("before"),
    preload: true,
  })
  await world.runtime.programs.ready
  await dispose()
  await installOne(world, "/bin/tool", { source: from("after") })
  await installOne(world, "/bin/last", { source: from("last"), preload: true })
  mayTalk.resolve()
  expect(await command).toBe("$ ")
  await until(() => world.compiled.length > 0)
  expect([loaded, world.compiled]).toEqual([["last"], ["/bin/last"]])
})
test("nor does it wait for good for a first command that says nothing", async () => {
  const world = new World({ "/bin/silent": ({ sleep }) => sleep(), "/bin/early": tell })
  await installOne(world, "/bin/silent", { source: WASM })
  const silent = world.runtime.spawn("/bin/silent")
  await installOne(world, "/bin/early", { source: WASM, preload: true })
  await until(() => world.compiled.includes("/bin/early"))
  await silent.kill()
})
/** A page whose first command says nothing, and a program that waits for it with its load. */
async function silentWorld() {
  const world = new World({ "/bin/silent": ({ sleep }) => sleep() })
  const heard: string[] = []
  await installOne(world, "/bin/silent", { source: WASM })
  const silent = world.runtime.spawn("/bin/silent")
  await installOne(
    world,
    "/bin/early",
    {
      source: async () => (heard.push("asked for"), WASM),
      preload: true,
    },
    (_, { kind }) => void heard.push(kind),
  )
  await until(() => world.started.length > 0)
  await settle()
  expect(heard).toEqual([])
  return { world, silent, heard }
}
test("the end of the runtime doesn't begin a load that still waited for the first command", async () => {
  const { world, silent, heard } = await silentWorld()
  const ended = failureOf(silent.result)
  await world.runtime.dispose()
  await ended
  await settle()
  expect([heard, world.compiled]).toEqual([[], []])
})
test("nor does a first command that ends because the workspace is lost", async () => {
  const { world, silent, heard } = await silentWorld()
  world.loseWorkspace()
  await silent.kill()
  await settle()
  expect([heard, world.compiled]).toEqual([[], []])
})
test("in a page that has started nothing, what is loaded ahead waits for nothing", async () => {
  const world = new World()
  await installOne(world, "/bin/early", { source: WASM, preload: true })
  const isCompiled = until(() => world.compiled.length > 0).then(() => "compiled")
  // Less than what a silent first command would cost.
  expect(await Promise.race([isCompiled, Bun.sleep(1000)])).toBe("compiled")
})
test("a first start tries a preload again that failed, and nobody waits for one", async () => {
  const world = new World({ "/bin/tool": tell, "/bin/other": tell })
  const kinds: string[] = []
  const arrives = Promise.withResolvers<Uint8Array>()
  let loads = 0
  const source = async (): Promise<Uint8Array> => {
    if (++loads === 1) throw new Error("the source is not available")
    return WASM
  }
  await installOne(
    world,
    "/bin/tool",
    {
      source,
      preload: true,
    },
    (_, { kind }) => void kinds.push(kind),
  )
  await installOne(world, "/bin/slow", { source: () => arrives.promise, preload: true })
  await installOne(world, "/bin/other", { source: WASM })
  expect(await world.print("/bin/other")).toBe("/bin/other")
  await until(() => kinds.includes("error"))
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect(kinds).toEqual(["preparing", "error", "preparing", "loaded"])
  arrives.resolve(WASM)
})
test("preloads at the same time share the compiling too, and a later one looks again", async () => {
  const world = new World()
  const { programs } = world.runtime
  await programs.onDemand(new Tool().pkg)
  await Promise.all([programs.preload("tool"), programs.get("tool")!.preload()])
  expect(world.compiled).toEqual(["/usr/bin/tool"])
  await programs.preload("tool")
  expect(world.compiled).toEqual(["/usr/bin/tool", "/usr/bin/tool"])
})
test("a program that is released while it is loaded ahead is not compiled", async () => {
  const world = new World()
  const arrives = Promise.withResolvers<Uint8Array>()
  let isAsked = false
  const source = (): Promise<Uint8Array> => ((isAsked = true), arrives.promise)
  const { dispose } = await installOne(world, "/bin/tool", { source, preload: true })
  await until(() => isAsked)
  await dispose()
  arrives.resolve(WASM)
  await settle()
  expect(world.compiled).toEqual([])
  expect(await world.mode("/bin/tool")).toBeUndefined()
})
test("a preload of the collection compiles the program too, and of a script what runs it", async () => {
  const world = new World()
  const script = { interpreter: "/bin/runs", source: async () => "" }
  const programs = [
    { path: "/bin/script", script },
    { path: "/bin/runs", source: async () => WASM },
  ]
  await world.runtime.programs.preload({ name: "both", programs })
  expect(new Set(world.compiled)).toEqual(new Set(["/bin/runs"]))
})

// Receipts

test("a receipt has to fit the bytes, as it was when the program was installed", async () => {
  const world = new World({ "/bin/good": tell, "/bin/changed": tell, "/bin/other": tell })
  const good = await receiptFor(WASM)
  const changed = structuredClone(good)
  const wrong: Record<string, unknown> = {
    other: await receiptFor(bytesOf("others")),
    flipped: await receiptFor(WASM.map((byte, at) => (at === WASM.length - 1 ? byte ^ 1 : byte))),
    old: { ...good, revision: WAFFLIFY_REVISION - 1 },
    more: { ...good, more: true },
    self: Object.assign(structuredClone(good), { self: good }),
  }
  await installPrograms(world.runtime, [
    one("good", { prepared: good }),
    one("changed", { prepared: changed }),
  ])
  Object.assign(changed, { revision: WAFFLIFY_REVISION - 1 })
  expect(await world.exit("/bin/good")).toMatchObject({ code: 0 })
  expect(await world.exit("/bin/changed")).toMatchObject({ code: 0 })
  for (const [name, prepared] of Object.entries(wrong)) {
    await installPrograms(world.runtime, [one(name, { prepared })])
    expect(await world.exit(`/bin/${name}`)).toMatchObject({ error: "EIO" })
  }
  const code = failureOf(installPrograms(world.runtime, [one("code", { prepared: () => 1 })]))
  expect(await code).toBeInstanceOf(TypeError)
})
test("a receipt with a relative address is refused at once, and any other one belongs to the bytes", async () => {
  const world = new World({ "/bin/good": tell, "/bin/again": tell })
  const receipt = await receiptFor(WASM)
  const relative = one("bad", { prepared: { ...receipt, copies: ["./bad.fork.wasm"] } })
  const refused = await failureOf(installPrograms(world.runtime, [relative]))
  expect(refused).toBeInstanceOf(TypeError)
  expect(String(refused)).toContain("copies must be an array of absolute addresses")
  const addressesOf = (page: string): string[] => [`https://a.example/${page}/tool.fork.wasm`]
  for (const name of ["good", "again"]) {
    const prepared = { ...receipt, copies: addressesOf(name) }
    await installPrograms(world.runtime, [one(name, { prepared })])
    expect(await world.exit(`/bin/${name}`)).toMatchObject({ code: 0 })
  }
  // It is one program, so it has one number.
  expect(world.placed).toEqual(["good", "again"].map((name) => [0, addressesOf(name)]))
})
test("a packed program has to be for this kernel, and its receipt has to name all of its files", async () => {
  const names = ["right", "without", "few", "many", "older", "newer"] as const
  const world = new World(Object.fromEntries(names.map((name) => [`/bin/${name}`, tell])))
  const packedAs = (more: object = {}): Uint8Array<ArrayBuffer> => {
    const copies = ["0", "1"].map((digit) => ({ bytes: 1, sha256: digit.repeat(64) }))
    const fork = { copies, stackPointer: 0, started: 0, setMode: 0 }
    const first = { pages: 1, from: 0, length: 0 }
    const about = { id: "tool", first, again: true, shared: false, long: false, fork }
    const [section, text] = sectionOf({ ...about, ...more })
    return withSection(WASM, section, bytesOf(text))
  }
  const files = ["a", "b", "c"].map((name) => `https://a.example/${name}.wasm`)
  const given: Record<(typeof names)[number], readonly [object, readonly string[] | undefined]> = {
    right: [{}, files.slice(0, 2)],
    without: [{}, undefined],
    few: [{}, files.slice(0, 1)],
    many: [{}, files],
    older: [{ version: PACK_VERSION - 1 }, undefined],
    newer: [{ tool: WAFFLIFY_REVISION + 1 }, undefined],
  }
  const heard: Record<string, string> = {}
  const onLoad = ({ path }: { readonly path: string }, state: ProgramLoadState): void => {
    if (state.kind === "error") heard[path] = String(state.error)
  }
  for (const name of names) {
    const [more, copies] = given[name]
    const bytes = packedAs(more)
    const prepared = { ...(await receiptFor(bytes)), copies }
    const pkg = one(name, { source: async () => bytes, prepared })
    await installPrograms(world.runtime, [pkg], { onLoad })
  }
  const ends = await Promise.all(names.map((name) => world.exit(`/bin/${name}`)))
  const failed = names.filter((_, at) => ends[at]?.kind === "start-failed")
  expect(failed).toEqual(["few", "many", "older", "newer"])
  const counted = "comes with 2 files of copies for fork, and its receipt has"
  const other = "was prepared for another version of this runtime"
  expect(heard).toEqual({
    "/bin/few": expect.stringContaining(`${counted} 1 addresses`),
    "/bin/many": expect.stringContaining(`${counted} 3 addresses`),
    "/bin/older": expect.stringContaining(`${other} (format ${PACK_VERSION - 1}, `),
    "/bin/newer": expect.stringMatching(/wafflify revision 9; .*Build it again with/),
  })
})
test("a program with a receipt is refused when the kernel can know no more", async () => {
  const world = new World({ "/bin/late": tell })
  await installPrograms(world.runtime, [one("late", { prepared: await receiptFor(WASM) })])
  for (let number = 1; number <= MAX_PROGRAMS; number++)
    world.image.vouched.add(new Int32Array(SOURCE_WORDS).fill(number), 1)
  expect(await world.exit("/bin/late")).toMatchObject({ error: "EIO" })
})
test("the page vouches for a program with a receipt before its file has the bytes, and for no other one", async () => {
  const [good, plain, wrong] = [wasmOf(100), wasmOf(200), wasmOf(300)] as const
  const real = await sourceOf(good)
  const world = new World({ "/bin/good": tell, "/bin/plain": tell, "/bin/wrong": tell })
  const { files, image } = world
  const seen: Promise<number>[] = []
  hearFiles(files, (source) => {
    // Before, it awaits bytes that nobody knows, of the size that the receipt names.
    if (isSameSource(source, real)) seen.push(image.vouched.numberOf(good))
  })
  await installPrograms(world.runtime, [
    one("good", { source: async () => good, prepared: await receiptFor(good) }),
    one("plain", { source: async () => plain }),
    one("wrong", { source: async () => wrong, prepared: await receiptFor(plain) }),
  ])
  expect(await image.vouched.numberOf(good)).toBe(NONE)
  for (const name of ["good", "plain", "wrong"]) await world.exit(`/bin/${name}`)
  expect(await Promise.all(seen)).toEqual([0])
  expect(await image.vouched.numberOf(plain)).toBe(NONE)
  expect(await image.vouched.numberOf(wrong)).toBe(NONE)
})

test("a preload says that a script's interpreter is missing, and works once it is there", async () => {
  const { runtime, beside } = new World()
  const { programs } = runtime
  const script = { interpreter: "/bin/late", source: async () => "text" }
  const pkg = { name: "script", programs: [{ path: "/bin/script", script }] }
  const missing = {
    code: "ENOENT",
    message: "Program /bin/script needs /bin/late, which isn't there",
  }
  expect(await failureOf(programs.preload(pkg))).toMatchObject(missing)
  const handle = programs.get("script")!
  expect(handle.state).toMatchObject({ kind: "error", error: missing })
  await programs.onDemand(one("late"))
  await programs.preload("script")
  expect([handle, programs.get("late")!].map(({ state }) => state.kind)).toEqual([
    "loaded",
    "loaded",
  ])
  // Its own text stays when the interpreter goes, so only the state can say it.
  await programs.get("late")!.remove()
  expect(await failureOf(programs.preload("script"))).toMatchObject(missing)
  expect(handle.state.kind).toBe("error")
  // An ordinary file will do, also behind a link, but the link alone is not enough.
  beside.root.symlink("/bin/other", "/bin/late")
  expect(await failureOf(programs.preload("script"))).toMatchObject(missing)
  await runtime.filesystem.writeFile("/bin/other", WASM, { mode: 0o755 })
  await programs.preload("script")
  expect(handle.state.kind).toBe("loaded")
})
test("a page can tell why a preload failed by its error's code or name", async () => {
  const { programs } = new World().runtime
  const text = one("text", { source: async () => bytesOf("no program") })
  expect(await failureOf(programs.preload(text))).toMatchObject({ code: "ENOEXEC" })
  const cut = one("cut", { source: async () => wasmOf(40).subarray(0, 30) })
  expect(await failureOf(programs.preload(cut))).toMatchObject({ code: "ENOEXEC" })
  const slow = new Tool({ gate: new Promise(() => {}) })
  const loading = failureOf(programs.preload(slow.pkg))
  await until(() => slow.loads === 1)
  await programs.get("tool")!.remove()
  expect(await loading).toMatchObject({ name: "AbortError" })
})
