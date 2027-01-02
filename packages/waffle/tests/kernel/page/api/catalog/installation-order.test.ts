/** Calls can wait for the installer, another package, or a turn of the filesystem. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { chooseForFile } from "../../../scene.ts"
import { endWorlds, failureOf, hearFiles, one, tell, until, WASM, wasmOf, World } from "./world.ts"

await chooseForFile(afterAll)
afterEach(endWorlds)

const TOOL = "/bin/tool"
const ALIAS = "/bin/alias"

test("an installed package keeps its adapter when selected again after the name was released", async () => {
  const world = new World({ [TOOL]: tell })
  const { programs, registerAdapter } = world.runtime
  const release = registerAdapter("bun", "https://site.example/bun.js")
  const pkg = one("tool", { adapter: "bun" })
  await programs.onDemand(pkg)
  const first = programs.get(TOOL)
  release()
  await programs.onDemand(pkg)
  await programs.preload(pkg)
  expect(programs.get(TOOL)).toBe(first)
  expect(first?.state.kind).toBe("loaded")
  expect(world.lanes.adapters).toHaveLength(1)
})

test("a script loaded ahead finds its interpreter later in the same package", async () => {
  const world = new World()
  const script = { interpreter: "/bin/sh", source: async () => "x" }
  const programs = [
    { path: "/bin/script", script, preload: true },
    { path: TOOL, source: WASM },
    { path: "/bin/sh", source: WASM },
  ]
  await world.runtime.programs.onDemand({ name: "both", programs })
  const handle = world.runtime.programs.get("script")!
  await until(() => ["loaded", "error"].includes(handle.state.kind))
  expect(handle.state.kind).toBe("loaded")
  await until(() => world.compiled.includes("/bin/sh"))
})

test("an unknown preload name leaves the package beside it installed", async () => {
  const world = new World({ [TOOL]: tell })
  const { programs } = world.runtime
  expect(String(await failureOf(programs.preload(one("tool"), "nobody")))).toContain(
    "not installed",
  )
  expect(programs.get("tool")?.path).toBe(TOOL)
  expect(await world.print(TOOL)).toBe(TOOL)
})

test("the collection takes the program list before waiting", async () => {
  const { programs } = new World().runtime
  const list = one("tool").programs.slice()
  const adding = programs.onDemand({ name: "tool", programs: list })
  list.push(...one("more").programs)
  await adding
  expect(Array.from(programs, ({ path }) => path)).toEqual([TOOL])
})

test("handles and preloads keep the paths of the call", async () => {
  const world = new World()
  const { programs } = world.runtime
  const program = { path: TOOL, aliases: [ALIAS], source: WASM }
  const adding = programs.onDemand({ name: "tool", programs: [program] })
  program.path = "/bin/changed"
  program.aliases[0] = "/bin/other"
  await adding
  const handle = programs.get(ALIAS)
  expect(handle?.path).toBe(TOOL)
  expect(programs.get("tool")).toBe(handle)
  await programs.preload(ALIAS)
  expect(world.compiled).toEqual([TOOL])
  expect(await failureOf(programs.onDemand(one("alias")))).toMatchObject({ path: ALIAS })
})

test("startup copies package bytes during createRuntime", async () => {
  const source = wasmOf(40)
  const world = new World({ [TOOL]: tell }, { programs: { onDemand: [one("tool", { source })] } })
  source.fill(0)
  expect(await world.exit(TOOL)).toMatchObject({ kind: "exited" })
})

test("an abort while the last file is made rejects the call and removes its files", async () => {
  const world = new World()
  const stop = new AbortController()
  const { signal } = stop
  hearFiles(world.files, () => stop.abort())
  const failed = await failureOf(installPrograms(world.runtime, [one("tool")], { signal }))
  expect(String(failed)).toContain("cancelled")
  expect(await world.mode(TOOL)).toBeUndefined()
  expect(world.runtime.programs.path).toEqual([])
})

/** Run a command immediately after the installer publishes its first file. */
function afterFirstFile({ files }: World, start: () => Promise<void>): void {
  let made = false
  hearFiles(files, () => {
    made = true
  })
  const { patient } = files
  files.patient = async (work) => {
    const result = await patient.call(files, work)
    if (!made) return result
    files.patient = patient
    await start()
    return result
  }
}

test("a command starting during placement is not a conflict with its own file", async () => {
  const world = new World({ [TOOL]: tell, [ALIAS]: tell })
  world.runtime.registerAdapter("tool", "https://site.example/tool.js")
  await world.runtime.filesystem.stat("/")
  let output: string | undefined
  afterFirstFile(world, async () => {
    output = await world.print(TOOL)
  })
  const pkg = one("tool", { adapter: "tool", aliases: [ALIAS] })
  const installed = await installPrograms(world.runtime, [pkg])
  expect(output).toBe(TOOL)
  expect(await world.print(ALIAS)).toBe(ALIAS)
  await installed.dispose()
  expect(await world.mode(TOOL)).toBeUndefined()
})

test("a conflict waits for this installation's running command before rejecting", async () => {
  const world = new World({ [TOOL]: ({ sleep }) => sleep() })
  const { runtime } = world
  await runtime.filesystem.writeFile(ALIAS, "mine")
  let running: ReturnType<typeof runtime.spawn> | undefined
  afterFirstFile(world, async () => {
    running = runtime.spawn(TOOL)
    await until(() => world.started.includes(TOOL))
  })
  let failed = false
  const conflict = failureOf(installPrograms(runtime, [one("tool", { aliases: [ALIAS] })]))
  void conflict.then(() => {
    failed = true
  })
  try {
    await until(
      async () => failed || (running !== undefined && (await world.mode(TOOL)) === undefined),
    )
    expect(failed).toBe(false)
    expect(runtime.programs.path).toEqual(["/bin"])
  } finally {
    await running?.kill()
  }
  expect(await conflict).toMatchObject({ path: ALIAS })
  expect(runtime.programs.path).toEqual([])
  expect(await runtime.filesystem.readText(ALIAS)).toBe("mine")
})

test("a failed collection call starts no background load before rollback", async () => {
  const world = new World()
  const { runtime } = world
  runtime.registerAdapter("tool", "https://site.example/tool.js")
  await runtime.filesystem.writeFile(ALIAS, "mine")
  const early = one("tool", { adapter: "tool", preload: true })
  const adding = runtime.programs.onDemand(early, one("middle"), one("alias"))
  expect(await failureOf(adding)).toMatchObject({ path: ALIAS })
  expect(world.lanes.asked).toBe(0)
  expect(await world.mode(TOOL)).toBeUndefined()
  expect(runtime.programs.path).toEqual([])
  expect(await runtime.filesystem.readText(ALIAS)).toBe("mine")
})
