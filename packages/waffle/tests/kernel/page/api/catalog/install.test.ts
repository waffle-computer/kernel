/** Packages that a page installs, on real tables and with a Worker that this thread plays. */
import { Making } from "../../../../../kernel/core/making.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { linkedSource } from "../../../../../kernel/linking/linked-source.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import {
  ProgramConflictError,
  type PackageProgram,
  type ProgramInstallation,
  type ProgramPackage,
  ProgramRollbackError,
} from "../../../../../kernel/page/types/programs.ts"
import { core, coreMember, library, member } from "../../../linking/members.ts"
import { around } from "../files/around.ts"
import {
  afterNextLook,
  bytesOf,
  changeNames,
  endWorlds,
  failureOf,
  one,
  settle,
  tell,
  Tool,
  TOOL_PATHS,
  toolBehaviours,
  until,
  wasmOf,
  WASM,
  World,
} from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endWorlds)

/** The page reads so much in more than one piece. */
const LARGE = 600 * 1024
const NOT_THERE = { kind: "start-failed", error: "ENOENT" }

test("an installed program is there at once, and nothing is loaded until it runs", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool()
  const { path, executables } = await installPrograms(world.runtime, [tool.pkg])
  expect(path).toEqual(["/usr/bin", "/bin"])
  expect(executables).toEqual(TOOL_PATHS)
  for (const each of TOOL_PATHS) expect(await world.mode(each)).toBe(0o755)
  expect(world.runtime.programs.path).toEqual(["/usr/bin", "/bin"])
  expect(tool.loads).toBe(0)
  expect(await world.print("/usr/bin/tool", ["a"])).toBe("/usr/bin/tool a")
  expect(tool.loads).toBe(1)
})
test("a package can bring its program in any kind of buffer", async () => {
  const world = new World(toolBehaviours(tell))
  const room = { maxByteLength: 2 * WASM.length }
  for (const bytes of [
    new ArrayBuffer(WASM.length, room),
    new SharedArrayBuffer(WASM.length),
    new SharedArrayBuffer(WASM.length, room),
  ].flatMap((buffer) => [new Uint8Array(buffer), Buffer.from(buffer)])) {
    bytes.set(WASM)
    const { dispose } = await installPrograms(world.runtime, [new Tool({ bytes }).pkg])
    expect(await world.print("/usr/bin/tool")).toBe("/usr/bin/tool")
    await dispose()
  }
})
const nothing = (): Promise<never> => Promise.reject(new Error("changed after the call"))
/** What the page changes right after the call that installs it. Each program prints the name it was started with. */
const CHANGED = {
  "its source": () => {
    const program = { path: "/bin/tool", source: async (): Promise<Uint8Array> => WASM }
    return { program, change: () => (program.source = nothing) }
  },
  "its address": () => {
    const wasm = new URL(`data:application/wasm;base64,${WASM.toBase64()}`)
    const program = { path: "/bin/tool", wasm }
    return { program, change: () => (wasm.href = "data:,changed") }
  },
  "its largest size": () => {
    const wasm = new URL(`data:application/wasm;base64,${WASM.toBase64()}`)
    const program = { path: "/bin/tool", wasm, maxDownloadBytes: WASM.length }
    return { program, change: () => (program.maxDownloadBytes = 1) }
  },
  "a script's text": () => {
    const script = { interpreter: "/bin/run", source: async () => "" }
    return { program: { path: "/bin/tool", script }, change: () => (script.source = nothing) }
  },
  "a script's interpreter": () => {
    const script = { interpreter: "/bin/run", source: async () => "" }
    const change = (): string => (script.interpreter = "/bin/missing")
    return { program: { path: "/bin/tool", script }, change }
  },
} satisfies Record<string, () => { program: PackageProgram; change: () => unknown }>
test.each(Object.entries(CHANGED))(
  "a package that changes right after the call is installed as it was: %s",
  async (_, make) => {
    const world = new World({ "/bin/tool": tell, "/bin/run": tell })
    const { program, change } = make()
    const heard = new Set<PackageProgram>()
    const packages = [one("run"), { name: "tool", programs: [program] }]
    const installing = installPrograms(world.runtime, packages, {
      onLoad: (each) => void (each.path === "/bin/tool" && heard.add(each)),
    })
    change()
    await installing
    expect(await world.print("/bin/tool")).toEndWith("/bin/tool")
    // The page knows its own one again.
    expect(heard.size).toBe(1)
    expect(heard.has(program)).toBe(true)
  },
)
test("programs that start together share one load, also under other names", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool()
  await installPrograms(world.runtime, [tool.pkg])
  const paths = TOOL_PATHS.concat(TOOL_PATHS)
  expect(await Promise.all(paths.map((path) => world.print(path)))).toEqual(paths)
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect(tool.loads).toBe(1)
})
test("a load that fails ends only that start, and the next one tries again", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool({ failures: 2 })
  await installPrograms(world.runtime, [tool.pkg])
  const failed = { kind: "start-failed", error: "EIO" }
  expect(await world.exit("/usr/bin/tool")).toMatchObject(failed)
  expect(await world.exit("/bin/tool")).toMatchObject(failed)
  expect(await world.exit("/usr/bin/tool")).toMatchObject({ kind: "exited", code: 0 })
  expect(tool.loads).toBe(3)
})
test("bytes that are no program are refused each time, and never stay in the file", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool({ bytes: bytesOf("<!doctype html>") })
  await installPrograms(world.runtime, [tool.pkg])
  const refused = { kind: "start-failed", error: "EIO" }
  expect(await world.exit("/usr/bin/tool")).toMatchObject(refused)
  expect(await world.exit("/usr/bin/tool")).toMatchObject(refused)
  expect(tool.loads).toBe(2)
})
test("a program that arrives cut off is refused, and loaded again by the next start", async () => {
  const world = new World(toolBehaviours(tell))
  const whole = wasmOf(1000)
  // In the contents of a section, in its size, and before that.
  const parts = [999, 12, 9].map((size) => whole.slice(0, size))
  let loads = 0
  const source = async (): Promise<Uint8Array> => parts[loads++] ?? whole
  await installPrograms(world.runtime, [one("tool", { source })])
  while (loads < parts.length)
    expect(await world.exit("/bin/tool")).toMatchObject({ kind: "start-failed", error: "EIO" })
  expect(await world.exit("/bin/tool")).toMatchObject({ kind: "exited", code: 0 })
  expect(await world.runtime.filesystem.readFile("/bin/tool")).toEqual(whole)
  expect(loads).toBe(4)
})
test("the page hears which part of a program doesn't come or doesn't fit, and the program can't be read", async () => {
  const world = new World({ "/bin/joined": tell })
  const errors: unknown[] = []
  let part = async (): Promise<Uint8Array> => {
    throw new TypeError("offline")
  }
  const libraries = [{ ...member("engine", library()), source: () => part() }]
  const source = linkedSource({ core: coreMember(core()), libraries, reserve: "reserve" })
  await installPrograms(world.runtime, [one("joined", { source })], {
    onLoad: (_, state) => void (state.kind === "error" && errors.push(state.error)),
  })
  const unread = { kind: "start-failed", error: "EIO" }
  expect(await world.exit("/bin/joined")).toMatchObject(unread)
  part = async () => bytesOf("<!doctype html>")
  expect(await world.exit("/bin/joined")).toMatchObject(unread)
  const refused = { code: "ENOEXEC", message: expect.stringMatching(/^link engine: /) as string }
  expect(errors).toMatchObject([{ message: "offline" }, refused])
  part = async () => library()
  expect(await world.exit("/bin/joined")).toMatchObject({ kind: "exited", code: 0 })
})
test("another name never gets what somebody writes to the first one meanwhile", async () => {
  const world = new World(toolBehaviours(tell))
  const [right, wrong] = [wasmOf(LARGE, 1), wasmOf(LARGE, 2)] as const
  const tool = new Tool({ bytes: right })
  await installPrograms(world.runtime, [tool.pkg])
  await world.exit("/usr/bin/tool")
  const { files, beside } = world
  let isWritten = false
  const end = around(files, "read", (call, [, , at]) => {
    // The page has read one piece of the file.
    if (Number(at) > 0 && !isWritten) {
      isWritten = true
      beside.root.put("/usr/bin/tool", wrong)
    }
    return call()
  })
  expect(await world.exit("/bin/tool")).toMatchObject({ kind: "exited", code: 0 })
  end()
  expect(isWritten).toBe(true)
  expect(await world.runtime.filesystem.readFile("/bin/tool")).toEqual(right)
  expect(tool.loads).toBe(2)
})
test("two programs of one call with the same path change nothing", async () => {
  const world = new World()
  const packages = [new Tool().pkg, one("tool")]
  const error = await failureOf(installPrograms(world.runtime, packages))
  expect(error).toBeInstanceOf(ProgramConflictError)
  expect(await world.runtime.filesystem.readFile("/usr/bin/tool")).toBeUndefined()
  await installPrograms(world.runtime, [new Tool().pkg])
})
test("a path that somebody has takes back all of the call, and every package releases what it has", async () => {
  const world = new World()
  await world.runtime.filesystem.writeFile("/bin/tool", "mine")
  const tool = new Tool()
  const error = await failureOf(installPrograms(world.runtime, [one("first"), tool.pkg]))
  expect(error).toBeInstanceOf(ProgramConflictError)
  expect(await world.mode("/bin/first")).toBeUndefined()
  expect(await world.mode("/usr/bin/tool")).toBeUndefined()
  expect(await world.runtime.filesystem.readText("/bin/tool")).toBe("mine")
  expect([tool.loads, tool.disposals]).toEqual([0, 1])
  expect(world.runtime.programs.path).toEqual([])
  await world.runtime.filesystem.remove("/bin/tool")
  await installPrograms(world.runtime, [tool.pkg])
})
test("a failure while it is taken back is not lost", async () => {
  const world = new World()
  await world.runtime.filesystem.writeFile("/bin/tool", "mine")
  const dispose = (): Promise<void> => Promise.reject(new Error("cannot release"))
  const error = await failureOf(installPrograms(world.runtime, [{ ...new Tool().pkg, dispose }]))
  expect(error).toBeInstanceOf(ProgramRollbackError)
  expect((error as ProgramRollbackError).errors).toHaveLength(2)
})
test("a removal that can't ask for the files is told, and does the rest", async () => {
  const world = new World(toolBehaviours(tell))
  const [tool, next] = [new Tool(), new Tool()]
  const installed = await installPrograms(world.runtime, [tool.pkg])
  const asking = spyOn(world.files, "patient").mockImplementationOnce(() =>
    Promise.reject(new Error("the disk is gone")),
  )
  const failure = await failureOf(installed.dispose())
  asking.mockRestore()
  expect(failure).toBeInstanceOf(ProgramRollbackError)
  expect((failure as ProgramRollbackError).errors.map(String)).toEqual(["Error: the disk is gone"])
  expect(tool.disposals).toBe(1)
  expect(await world.isRunnable("/usr/bin/tool")).toBe(false)
  await installPrograms(world.runtime, [next.pkg])
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("a removal goes well while a Worker is in the middle of a change of names", async () => {
  const world = new World()
  const installed = await installPrograms(world.runtime, [new Tool().pkg])
  afterNextLook(world.files, () => changeNames(world.files))
  expect(await failureOf(installed.dispose())).toBeUndefined()
  expect(await world.isRunnable("/usr/bin/tool")).toBe(false)
})
test("a second installation of the same path is refused, and harms nothing", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool()
  await installPrograms(world.runtime, [tool.pkg])
  const again = await failureOf(installPrograms(world.runtime, [tool.pkg]))
  expect(tool.disposals).toBe(0)
  expect(String(again)).toContain("already registered")
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("a wrong path, a wrong limit and a program without bytes fail before anything changes", async () => {
  const world = new World()
  const wasm = new URL("http://localhost/tool.wasm")
  const wrong: readonly (readonly [object, typeof TypeError | typeof RangeError])[] = [
    [{ aliases: ["bin/tool"] }, TypeError],
    [{ aliases: ["/bin/../tool"] }, TypeError],
    [{ source: undefined }, TypeError],
    [{ source: undefined, wasm, maxDownloadBytes: 0 }, RangeError],
    [{ source: undefined, wasm, maxDownloadBytes: 1.5 }, RangeError],
  ]
  for (const [more, kind] of wrong) {
    const packages = [one("good"), one("bad", more)]
    expect(await failureOf(installPrograms(world.runtime, packages))).toBeInstanceOf(kind)
    expect(await world.mode("/bin/good")).toBeUndefined()
  }
})
test("what needs a Worker of its own is refused by name", async () => {
  const world = new World()
  const launch = (): never => {
    throw new Error("nobody asks")
  }
  const programs = [{ launch }, { argv0: "/python" }]
  for (const more of programs)
    expect(String(await failureOf(installPrograms(world.runtime, [one("tool", more)])))).toContain(
      Object.keys(more)[0]!,
    )
  const launcher = await failureOf(
    installPrograms(world.runtime, [one("tool")], { launcher: launch }),
  )
  expect(String(launcher)).toContain("launcher")
})

test("after its removal a program is gone, once, and can be installed again", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool()
  const installation = await installPrograms(world.runtime, [tool.pkg])
  await world.exit("/bin/tool")
  const gone = installation.dispose()
  expect(installation.dispose()).toBe(gone)
  const early = await failureOf(installPrograms(world.runtime, [tool.pkg]))
  expect(String(early)).toContain("already registered")
  await gone
  for (const path of TOOL_PATHS) expect(await world.mode(path)).toBeUndefined()
  expect(await world.exit("/bin/tool")).toMatchObject(NOT_THERE)
  expect(tool.disposals).toBe(1)
  await installPrograms(world.runtime, [tool.pkg])
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  expect(tool.loads).toBe(2)
})
test("a file that somebody has put in its place stays", async () => {
  const world = new World(toolBehaviours(tell))
  const tool = new Tool()
  const installation = await installPrograms(world.runtime, [tool.pkg])
  await world.replace("/usr/bin/tool", "mine")
  // The other name still works.
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
  // Written to, not replaced.
  await world.runtime.filesystem.writeFile("/bin/tool", "mine too")
  await installation.dispose()
  expect(await world.runtime.filesystem.readText("/usr/bin/tool")).toBe("mine")
  expect(await world.runtime.filesystem.readText("/bin/tool")).toBe("mine too")
})
test("what an earlier page has left is taken over with its mode, and stays without its contents", async () => {
  const world = new World(toolBehaviours(tell))
  await world.runtime.programs.ready
  const { root } = world.beside
  const left = new Int32Array(8).fill(7)
  root.mkdir("/usr/bin")
  const earlier = { path: "/bin/tool", mode: 0o755, size: 123, source: left }
  root.make({ kind: Making.LATER, ...earlier, isOfImage: true })
  expect(root.chmod("/bin/tool", 0o711)).toBe(0)
  const tool = new Tool()
  const installation = await installPrograms(world.runtime, [tool.pkg])
  expect(await world.mode("/bin/tool")).toBe(0o711)
  // Both files have their contents now.
  for (const path of TOOL_PATHS) expect(await world.exit(path)).toMatchObject({ code: 0 })
  await installation.dispose()
  expect(await world.mode("/usr/bin/tool")).toBeUndefined()
  expect(await world.mode("/bin/tool")).toBe(0o711)
  expect((await world.exit("/bin/tool"))?.kind).toBe("start-failed")
})
test("a package keeps what it has until its running programs are over", async () => {
  const world = new World(toolBehaviours(({ sleep }) => sleep()))
  const tool = new Tool()
  const installation = await installPrograms(world.runtime, [tool.pkg])
  const running = world.runtime.spawn("/bin/tool")
  await until(() => world.started.length > 0)
  let isGone = false
  const gone = installation.dispose().then(() => (isGone = true))
  await until(async () => (await world.mode("/bin/tool")) === undefined)
  expect(await world.exit("/bin/tool")).toMatchObject(NOT_THERE)
  await settle()
  expect([isGone, tool.disposals]).toEqual([false, 0])
  await running.kill()
  await gone
  expect(tool.disposals).toBe(1)
})
type Answer = (signal: AbortSignal) => Promise<Uint8Array>
/** What an app may give the page to load a program with. */
const SOURCES: Readonly<Record<string, (answer: Answer) => Partial<PackageProgram>>> = {
  "a program": (answer) => ({ source: answer }),
  "a script": (answer) => ({
    source: undefined,
    script: { interpreter: "/bin/sh", source: async (signal) => String(await answer(signal)) },
  }),
}
const ENDS: Readonly<Record<string, (world: World, own: ProgramInstallation) => Promise<void>>> = {
  "the end of the runtime": ({ runtime }) => runtime.dispose(),
  "a removal": (_, installation) => installation.dispose(),
}
const LATE: Readonly<Record<string, (late: PromiseWithResolvers<Uint8Array>) => void>> = {
  "an answer": ({ resolve }) => resolve(WASM),
  "an error": ({ reject }) => reject(new Error("too late")),
}
const LATE_CASES = Object.keys(ENDS).flatMap((end) =>
  Object.keys(SOURCES).flatMap((what) =>
    Object.keys(LATE).map((outcome) => [end, what, outcome] as const),
  ),
)
test.each(LATE_CASES)(
  "%s ends the wait for the source of %s, and %s after that means nothing",
  async (end, what, outcome) => {
    const world = new World(toolBehaviours(tell))
    const late = Promise.withResolvers<Uint8Array>()
    let heard: AbortSignal | undefined
    const answer: Answer = (signal) => {
      heard = signal
      return late.promise
    }
    const states: string[] = []
    const pkg = one("late", SOURCES[what]!(answer))
    const installation = await installPrograms(world.runtime, [pkg], {
      onLoad: (_, { kind }) => void states.push(kind),
    })
    const run = failureOf(world.exit("/bin/late"))
    await until(() => heard !== undefined)
    expect(heard!.aborted).toBe(false)
    await ENDS[end]!(world, installation)
    expect(heard!.aborted).toBe(true)
    await run
    LATE[outcome]!(late)
    await settle()
    expect([states, world.started]).toEqual([["preparing"], []])
  },
)
test.each(
  Object.keys(ENDS).flatMap((end) => Object.keys(SOURCES).map((what) => [end, what] as const)),
)(
  "%s ends the signal of the source of %s, also when that has answered long ago",
  async (end, what) => {
    const world = new World({ "/bin/done": tell })
    let heard: AbortSignal | undefined
    const answer: Answer = async (signal) => {
      heard = signal
      return WASM
    }
    const loaded = Promise.withResolvers<void>()
    const installation = await installPrograms(
      world.runtime,
      [one("done", SOURCES[what]!(answer))],
      {
        onLoad: (_, { kind }) => void (kind === "loaded" && loaded.resolve()),
      },
    )
    const run = failureOf(world.exit("/bin/done"))
    await loaded.promise
    await run
    expect(heard!.aborted).toBe(false)
    await ENDS[end]!(world, installation)
    expect(heard!.aborted).toBe(true)
  },
)
test("an installation can be cancelled while the app hears that a program is wanted, and nobody asks for that one then", async () => {
  const world = new World(toolBehaviours(tell))
  const stop = new AbortController()
  const kinds: string[] = []
  let asked = 0
  const source = (): Promise<Uint8Array> => {
    asked++
    return new Promise(() => {})
  }
  const installation = await installPrograms(world.runtime, [one("slow", { source })], {
    signal: stop.signal,
    onLoad(_, { kind }) {
      kinds.push(kind)
      stop.abort()
    },
  })
  expect((await world.exit("/bin/slow"))?.kind).toBe("start-failed")
  await installation.dispose()
  expect({ kinds, asked }).toEqual({ kinds: ["preparing"], asked: 0 })
})
test.each([
  ["a Uint8Array", Uint8Array.from(WASM)],
  // Its `slice` makes no copy.
  ["a Buffer", Buffer.from(WASM)],
])(
  "a registered program stays as it was when the page changes its bytes in %s",
  async (_, source) => {
    const world = new World(toolBehaviours(tell))
    world.runtime.registerProgram("/usr/bin/tool", { source })
    source.fill(0)
    expect(await world.print("/usr/bin/tool")).toBe("/usr/bin/tool")
    expect(await world.runtime.filesystem.readFile("/usr/bin/tool")).toEqual(WASM)
  },
)
test("a registered program's source is given up too, and its late answer is not for the next one", async () => {
  const world = new World(toolBehaviours(tell))
  const { runtime } = world
  const late = Promise.withResolvers<Uint8Array>()
  let heard: AbortSignal | undefined
  let isAskedAgain = false
  const path = "/usr/bin/tool"
  const release = runtime.registerProgram(path, {
    source: (signal) => {
      heard = signal
      return late.promise
    },
  })
  const run = world.exit(path)
  await until(() => heard !== undefined)
  release()
  expect((await run)?.kind).toBe("start-failed")
  expect(heard!.aborted).toBe(true)
  const next = Promise.withResolvers<Uint8Array>()
  // The path is free again a moment after the release.
  await until(() => {
    try {
      runtime.registerProgram(path, { source: () => ((isAskedAgain = true), next.promise) })
      return true
    } catch (error) {
      if (error instanceof ProgramConflictError) return false
      throw error
    }
  })
  const second = world.print(path)
  await until(() => isAskedAgain)
  late.resolve(bytesOf("not a program"))
  await settle()
  next.resolve(WASM)
  expect(await second).toBe(path)
})
test("a removal ends a load that goes on, and then nothing starts", async () => {
  const world = new World(toolBehaviours(tell))
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ gate: gate.promise })
  const heard: string[] = []
  const installation = await installPrograms(world.runtime, [tool.pkg], {
    onLoad: (_, { kind }) => void heard.push(kind),
  })
  const exit = world.exit("/bin/tool")
  await until(() => tool.loads > 0)
  await installation.dispose()
  expect((await exit)?.kind).toBe("start-failed")
  gate.resolve()
  await settle()
  expect([tool.disposals, world.started.length]).toEqual([1, 0])
  expect(heard).toEqual(["preparing"])
  expect(await world.mode("/usr/bin/tool")).toBeUndefined()
})
test("a signal stops an installation, and later its loads", async () => {
  const world = new World(toolBehaviours(tell))
  const early = AbortSignal.abort()
  const refused = await failureOf(installPrograms(world.runtime, [one("a")], { signal: early }))
  expect(String(refused)).toContain("cancelled")
  const stop = new AbortController()
  const { signal } = stop
  const half = failureOf(installPrograms(world.runtime, [one("a"), one("b")], { signal }))
  stop.abort()
  expect(await half).toBeInstanceOf(Error)
  expect(await world.mode("/bin/a")).toBeUndefined()
  const later = new AbortController()
  const tool = new Tool()
  await installPrograms(world.runtime, [tool.pkg], { signal: later.signal })
  later.abort()
  expect((await world.exit("/bin/tool"))?.kind).toBe("start-failed")
  expect(tool.loads).toBe(0)
})
test("the end of the runtime stops an installation, a load and later calls", async () => {
  const world = new World(toolBehaviours(tell))
  const never = new Promise<void>(() => {})
  const gate = Promise.withResolvers<void>()
  const tool = new Tool({ gate: gate.promise })
  await installPrograms(world.runtime, [tool.pkg])
  const run = failureOf(world.exit("/bin/tool"))
  await until(() => tool.loads > 0)
  const half = failureOf(installPrograms(world.runtime, [one("a"), one("b")]))
  const end = world.runtime.dispose()
  gate.resolve()
  expect(await half).toBeInstanceOf(Error)
  expect(await run).toBeInstanceOf(Error)
  await end
  expect(String(await failureOf(installPrograms(world.runtime, [one("c")])))).toContain("disposed")
  // An installation of its own belongs to whoever made it, so nobody releases it now.
  expect(tool.disposals).toBe(0)
  void never
})
test("the end of the runtime ends every load, also when a package can't release what it has", async () => {
  const world = new World(toolBehaviours(tell))
  const dispose = (): Promise<void> => Promise.reject(new Error("cannot release"))
  const other = new Tool()
  await world.runtime.programs.onDemand({ ...one("bad"), dispose }, other.pkg)
  const loading = Promise.withResolvers<AbortSignal>()
  const source = (signal: AbortSignal): Promise<Uint8Array> => {
    loading.resolve(signal)
    return new Promise(() => {})
  }
  await installPrograms(world.runtime, [one("slow", { source })])
  const run = failureOf(world.exit("/bin/slow"))
  const signal = await loading.promise
  const failure = await failureOf(world.runtime.dispose())
  expect(failure).toMatchObject({
    message: "Program removal failed",
    errors: [expect.objectContaining({ message: "cannot release" })],
  })
  expect(await run).toBeInstanceOf(Error)
  expect([signal.aborted, other.disposals]).toEqual([true, 1])
  expect(await failureOf(world.runtime.dispose())).toBe(failure)
})
test("a program is told about, and a listener that throws changes nothing", async () => {
  const world = new World(toolBehaviours(tell))
  const heard: string[] = []
  const { reportError } = globalThis
  globalThis.reportError = () => {}
  try {
    await installPrograms(world.runtime, [new Tool({ failures: 1 }).pkg], {
      onLoad: ({ path }, { kind }) => {
        heard.push(`${path} ${kind}`)
        throw new Error("a bad listener")
      },
    })
    await world.exit("/bin/tool")
    await world.exit("/bin/tool")
  } finally {
    globalThis.reportError = reportError
  }
  const kinds = ["preparing", "error", "preparing", "loaded"]
  expect(heard).toEqual(kinds.map((kind) => `/usr/bin/tool ${kind}`))
})
test("each program of a package has its own bytes", async () => {
  const world = new World({ "/bin/one": tell, "/bin/two": tell })
  const pkg: ProgramPackage = {
    name: "both",
    programs: [one("one").programs[0]!, { path: "/bin/two", source: async () => bytesOf("no") }],
  }
  await installPrograms(world.runtime, [pkg])
  expect(await world.exit("/bin/one")).toMatchObject({ code: 0 })
  expect(await world.exit("/bin/two")).toMatchObject({ error: "EIO" })
  expect(WASM).toHaveLength(8)
})
