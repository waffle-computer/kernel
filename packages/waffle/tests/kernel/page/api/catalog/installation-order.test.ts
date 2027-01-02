/** Calls can wait for the installer, another package, or a turn of the filesystem. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { chooseForFile } from "../../../scene.ts"
import {
  adapterOf,
  endWorlds,
  failureOf,
  hearFiles,
  one,
  tell,
  until,
  WASM,
  wasmOf,
  World,
} from "./world.ts"

await chooseForFile(afterAll)
afterEach(endWorlds)

const TOOL = "/bin/tool"
const ALIAS = "/bin/alias"
const FIRST_ADAPTER = 1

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

// A selection still looks up the released name until the first call publishes its members.
test.failing("a pending package keeps its adapter after release", async () => {
  const world = new World()
  const { programs, registerAdapter } = world.runtime
  const release = registerAdapter("bun", "https://site.example/bun.js")
  const pkg = one("tool", { adapter: "bun" })
  const adding = programs.onDemand(pkg)
  release()
  const loading = failureOf(programs.preload(pkg))
  await adding
  expect(await loading).toBeUndefined()
  expect(programs.get(TOOL)?.state.kind).toBe("loaded")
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

test("an unknown preload name still lets the installed package load in the background", async () => {
  const world = new World()
  const { programs } = world.runtime
  const pkg = one("tool", { preload: true })
  expect(String(await failureOf(programs.preload(pkg, "nobody")))).toContain("not installed")
  // A later preload runs through the same installer after the background request.
  await programs.preload(one("other"))
  expect(programs.get(TOOL)?.state.kind).not.toBe("registered")
  await until(() => world.compiled.includes(TOOL))
  expect(programs.get(TOOL)?.state.kind).toBe("loaded")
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

type Start = () => Promise<void>

/** Run after the first file is published. The test can arm the same hook for another change. */
function afterFirstFile({ files }: World, start: Start): (again: Start) => void {
  let next: Start | undefined = start
  let made = false
  hearFiles(files, () => {
    made = true
  })
  const { patient } = files
  files.patient = async (work) => {
    const result = await patient.call(files, work)
    if (!made) return result
    made = false
    const run = next
    next = undefined
    await run?.()
    return result
  }
  return (again) => {
    next = again
  }
}

test("a command starting during placement is not a conflict with its own file", async () => {
  const world = await withAlias()
  let output: string | undefined
  afterFirstFile(world, async () => {
    output = await world.print(TOOL)
  })
  const installed = await installPrograms(world.runtime, [aliased()])
  expect(output).toBe(TOOL)
  expect(await world.print(ALIAS)).toBe(ALIAS)
  await installed.dispose()
  expect(await world.mode(TOOL)).toBeUndefined()
})

/** Let the next start ask for its source and run its ready continuations before resuming placement. */
function nextRequest({ files }: World): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const { hold } = files
  files.hold = (row, source) => {
    files.hold = hold
    setImmediate(resolve)
    return hold.call(files, row, source)
  }
  return promise
}

async function withAlias(): Promise<World> {
  const world = new World({ [TOOL]: tell, [ALIAS]: tell })
  world.runtime.registerAdapter("tool", "https://site.example/tool.js")
  await world.runtime.filesystem.stat("/")
  return world
}
const aliased = () => one("tool", { adapter: "tool", aliases: [ALIAS] })

test("a late alias starts on its first try while the primary file is still filling", async () => {
  const world = await withAlias()
  const { files } = world
  const { bring } = files
  const filling = Promise.withResolvers<void>()
  files.bring = async (...given) => {
    files.bring = bring
    const asked = nextRequest(world)
    filling.resolve()
    await asked
    return bring.apply(files, given)
  }
  let primary: Promise<string> | undefined
  afterFirstFile(world, () => {
    primary = world.print(TOOL)
    return filling.promise
  })
  await installPrograms(world.runtime, [aliased()])
  const [exit, output] = await Promise.all([world.exit(ALIAS), primary])
  expect(output).toBe(TOOL)
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(adapterOf(world, ALIAS)).toBe(FIRST_ADAPTER)
})

test("a second start sees the adapter before a late alias gets any bytes", async () => {
  const world = await withAlias()
  const again = afterFirstFile(world, async () => {
    expect(await world.print(TOOL)).toBe(TOOL)
  })
  await installPrograms(world.runtime, [aliased()])
  let second: Promise<string> | undefined
  again(() => {
    const asked = nextRequest(world)
    second = world.print(ALIAS)
    return asked
  })
  const seen: number[] = []
  const { files } = world
  const { bring } = files
  files.bring = (...given) => {
    seen.push(adapterOf(world, ALIAS))
    return bring.apply(files, given)
  }
  const first = await world.print(ALIAS)
  expect([first, await second]).toEqual([ALIAS, ALIAS])
  expect(new Set(seen)).toEqual(new Set([FIRST_ADAPTER]))
  expect(adapterOf(world, ALIAS)).toBe(FIRST_ADAPTER)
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
