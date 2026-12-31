import { expect, test } from "bun:test"
import { fullGC } from "bun:jsc"
import { join } from "node:path"
import type { Actor } from "../actor.ts"
import { UnlistedGlobalError } from "../allowlist.ts"
import { TICKS_PER_MS } from "../events.ts"
import { buildProgram, loadProgramModule } from "../program.ts"
import { WorldProperty } from "../properties.ts"
import { UnrepeatableTextError } from "../stacks.ts"
import { Verdict } from "../trace.ts"
import type { World } from "../world.ts"
import { failureOf, simulate, testProgram } from "./simulate.ts"
import type * as counterProgram from "./programs/counter.ts"
import type * as importMethod from "./programs/import-method.ts"
import type * as refusalsProgram from "./programs/refusals.ts"
import { heardChannel } from "./suites/refusals.ts"

const counter = await testProgram<typeof counterProgram>("counter")
const refusalCases = await testProgram<typeof refusalsProgram>("refusals")

test("each actor has its own module state, and a restart begins again", async () => {
  const counts: number[] = []
  const { verdict } = await simulate(async (world) => {
    const first = world.spawn("page", counter)
    const second = world.spawn("worker", counter)
    counts.push(await world.call(first, "increment", (program) => program.increment()))
    counts.push(await world.call(first, "increment", (program) => program.increment()))
    counts.push(await world.call(second, "increment", (program) => program.increment()))
    world.kill(first)
    const restarted = world.spawn("page", counter)
    expect(restarted.name).toBe("page#2")
    counts.push(await world.call(restarted, "increment", (program) => program.increment()))
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(counts).toEqual([1, 2, 1, 1])
})

test("a Worker runs on when the page that started it is gone", async () => {
  const { verdict } = await simulate(async (world) => {
    const page = world.spawn("page", counter)
    const worker = await world.call(page, "start", () => world.spawn("worker", counter))
    world.kill(page)
    expect(await world.call(worker, "increment", (program) => program.increment())).toBe(1)
  })
  expect(verdict).toBe(Verdict.PASSED)
})

test("a program sees a browser: no Bun, no process, and only virtual time", async () => {
  await simulate(async (world) => {
    const page = world.spawn("page", counter)
    const seen = await world.call(page, "surroundings", (program) => program.surroundings())
    expect(seen).toEqual({
      bun: "undefined",
      globalBun: "undefined",
      process: "undefined",
      globalProcess: "undefined",
      sameTimer: true,
      now: Date.UTC(2026, 0, 1),
      elapsed: 0,
    })
  })
})

test("the clocks of an actor that starts later agree", async () => {
  await simulate(async (world) => {
    const first = world.spawn("page", counter)
    await world.call(first, "clocks", (program) => program.clocks())
    await new Promise<void>((resolve) => {
      world.schedule("later", 5_000 * TICKS_PER_MS, resolve)
    })
    world.kill(first)
    const restarted = world.spawn("page", counter)
    const later = Date.UTC(2026, 0, 1) + 5_000
    expect(await world.call(restarted, "clocks", (program) => program.clocks())).toEqual([
      later,
      later,
    ])
  })
})

test("a program can parse a URL, but not make one that the engine would name", async () => {
  const refusal = async (use: (program: typeof counterProgram) => unknown): Promise<string> => {
    let error: unknown
    await simulate(async (world) => {
      const page = world.spawn("page", counter)
      expect(await world.call(page, "pathOf", ({ pathOf }) => pathOf("https://a.b/c?d"))).toBe("/c")
      await world.call(page, "use", use).catch((cause: unknown) => (error = cause))
    })
    return String(error)
  }
  expect(await refusal(({ objectUrl }) => objectUrl())).toBe(
    "Error: URL.createObjectURL is not simulated",
  )
  expect(await refusal(({ revoke }) => revoke("blob:any"))).toBe(
    "Error: URL.revokeObjectURL is not simulated",
  )
})

test("entropy comes from the seed, one stream per incarnation", async () => {
  const draw = async (seed: bigint): Promise<readonly unknown[]> => {
    const drawn: unknown[] = []
    const scenario = simulate(
      async (world) => {
        for (const id of ["page", "worker"]) {
          const actor = world.spawn(id, counter)
          drawn.push(await world.call(actor, "entropy", (program) => program.entropy()))
        }
      },
      { seed },
    )
    expect((await scenario).verdict).toBe(Verdict.PASSED)
    return drawn
  }
  const [page, worker] = await draw(7n)
  expect(page).not.toEqual(worker)
  expect(await draw(7n)).toEqual([page, worker])
  // The two seeds share their low 32 bits.
  expect(await draw(7n + (1n << 32n))).not.toEqual([page, worker])
})

const failInSimulator = (): never => {
  throw new Error("of the simulator")
}

test("the stack of an error shows only the program, under a name that is the same everywhere", async () => {
  const stacks: (string | undefined)[] = []
  const before = Error.prepareStackTrace
  await simulate(async (world) => {
    const page = world.spawn("page", counter)
    const add = async (use: (program: typeof counterProgram) => string | undefined) =>
      stacks.push(await world.call(page, "stack", use))
    await add((program) => program.stackAfter(program.ownError))
    await add((program) => program.stackAfter(program.engineError))
    await add((program) => program.stackAfter(failInSimulator))
  })
  const [own, engine, host] = stacks
  const at = String.raw`https://program\.invalid/main\.js:\d+:\d+`
  const inProgram = (name: string) =>
    new RegExp(String.raw`\n    at ${name} \(${at}\)\n    at stackAfter \(${at}\)$`)
  expect(own).toStartWith("RangeError: too far\n")
  expect(own).toMatch(inProgram("ownError"))
  expect(engine).toStartWith("TypeError: ")
  expect(engine).toMatch(inProgram("engineError"))
  expect(host).toMatch(
    new RegExp(String.raw`^Error: of the simulator\n    at stackAfter \(${at}\)$`),
  )
  expect(Error.prepareStackTrace).toBe(before)
})

/** The program looks at the stack of an error for the first time some events after it was made. */
const looksLate =
  (
    collect: () => void,
    fails: (program: typeof counterProgram) => () => unknown,
    look: (world: World, page: Actor<typeof counterProgram>) => Promise<unknown>,
  ) =>
  async (world: World): Promise<void> => {
    const page = world.spawn("page", counter)
    await world.call(page, "keep", (program) => program.keepError(fails(program)))
    collect()
    await world.call(page, "wait", () => {})
    collect()
    await look(world, page)
  }
const noteStack = async (world: World, page: Actor<typeof counterProgram>): Promise<void> =>
  world.note(await world.call(page, "stack", (program) => program.stackOfKept()))
const sendStack = (world: World, page: Actor<typeof counterProgram>): Promise<void> =>
  world.call(page, "send", (program) => program.sendStackOfKept())

test.each([
  ["noted", noteStack],
  ["sent", sendStack],
])("a collection before the first look at a stack that is %s changes nothing", async (_, look) => {
  const own = (program: typeof counterProgram) => program.ownError
  const plain = await simulate(looksLate(() => {}, own, look))
  const collected = await simulate(looksLate(fullGC, own, look))
  expect(plain.verdict).toBe(Verdict.PASSED)
  expect(collected.lines).toEqual(plain.lines)
})

test.each([
  ["noted", noteStack],
  ["sent", sendStack],
])("a stack that the engine writes in a collection ends the run when it is %s", async (_, look) => {
  const engine = (program: typeof counterProgram) => program.engineError
  expect((await simulate(looksLate(() => {}, engine, look))).verdict).toBe(Verdict.PASSED)
  const failure = await failureOf(simulate(looksLate(fullGC, engine, look)))
  expect(failure).toBeInstanceOf(UnrepeatableTextError)
})

test("an error of the simulated browser never says where it was made", async () => {
  await simulate(async (world) => {
    const page = world.spawn("page", refusalCases)
    const channel = heardChannel()
    const refused = await world.call(page, "refusals", ({ refusals }) => refusals(channel))
    const places = { stack: undefined, sourceURL: undefined }
    expect(refused).toEqual([
      { name: "DataCloneError", ...places },
      { name: "DataCloneError", ...places },
      { name: "InvalidCharacterError", ...places },
      { name: "AbortError", ...places },
      { name: "AbortError", ...places },
      { name: "AbortError", ...places },
      { name: "AbortError", ...places },
    ])
    expect(await world.call(page, "nothing", ({ decodeNothing }) => decodeNothing())).toBe(
      "TypeError",
    )
  })
})

test("an error that the program itself throws while something is cloned comes through", async () => {
  await simulate(async (world) => {
    const page = world.spawn("page", refusalCases)
    const channel = heardChannel()
    const thrown = await world.call(page, "getter", ({ failInClone }) => failInClone(channel))
    const stack = expect.stringMatching(/^RangeError: from the getter\n.*program\.invalid/)
    expect(thrown).toMatchObject([
      { name: "RangeError", stack },
      { name: "RangeError", stack },
    ])
  })
})

async function checkIdentity(own: DOMException): Promise<void> {
  await simulate(async (world) => {
    const page = world.spawn("page", refusalCases)
    const channel = heardChannel()
    const same = await world.call(page, "throw", ({ throwsSame }) => throwsSame(channel, own))
    expect(same).toEqual([true, true])
  })
}

test("engine errors name a loaded program or a file inside this checkout", async () => {
  const { url } = await loadProgramModule<{ url: string }>("export const url = import.meta.url")
  const checkout = join(import.meta.dir, "../../..")
  const written = {
    stack: "blob:deadbeef-cache",
    sourceURL: `${checkout}-other/a.js`,
    line: 3,
    column: 4,
  }
  const own = Object.assign(new DOMException(), written)
  await checkIdentity(own)
  expect(own).toMatchObject(written)
  for (const sourceURL of [url, import.meta.path]) {
    const error = Object.assign(new DOMException(), { ...written, sourceURL })
    await checkIdentity(error)
    expect(error.sourceURL).toBeUndefined()
    expect(error.stack).toBeUndefined()
  }
})

test("checking an exception runs neither its stack nor its sourceURL getter", async () => {
  const read: string[] = []
  const own: DOMException = Object.create(new DOMException(), {
    stack: { get: () => read.push("stack") },
    sourceURL: { get: () => read.push("sourceURL") },
  })
  await checkIdentity(own)
  expect(read).toEqual([])
})

const nameAndLength = ({ name, length }: { name: string; length: number }) => ({ name, length })

test("a run restores the abort functions installed after import", async () => {
  const { abort, any, timeout } = AbortSignal
  const controllerAbort = AbortController.prototype.abort
  const { addEventListener } = EventTarget.prototype
  const installed = {
    abort: abort.bind(AbortSignal),
    any: any.bind(AbortSignal),
    timeout: timeout.bind(AbortSignal),
  }
  const replacement = function (this: AbortController, reason?: unknown) {
    controllerAbort.call(this, reason)
  }
  try {
    Object.assign(AbortSignal, installed)
    AbortController.prototype.abort = replacement
    await simulate(() => {
      expect(AbortSignal.any).not.toBe(installed.any)
      expect(EventTarget.prototype.addEventListener).not.toBe(addEventListener)
      expect(nameAndLength(AbortSignal.any)).toEqual(nameAndLength(any))
      expect(nameAndLength(EventTarget.prototype.addEventListener)).toEqual(
        nameAndLength(addEventListener),
      )
      return Promise.resolve()
    })
    expect(EventTarget.prototype.addEventListener).toBe(addEventListener)
    expect(AbortSignal.abort).toBe(installed.abort)
    expect(AbortSignal.any).toBe(installed.any)
    expect(AbortSignal.timeout).toBe(installed.timeout)
    expect(AbortController.prototype.abort).toBe(replacement)
  } finally {
    Object.assign(AbortSignal, { abort, any, timeout })
    AbortController.prototype.abort = controllerAbort
  }
})

const secondWorld = () => failureOf(simulate(() => Promise.resolve()))
const alreadyRunning = new Error("A World is already running in this process")

test("a scenario cannot start a nested World", async () => {
  await simulate(async () => {
    const during = AbortSignal.abort
    expect(await secondWorld()).toEqual(alreadyRunning)
    expect(AbortSignal.abort).toBe(during)
  })
})

test("two Worlds cannot overlap while the first is finishing", async () => {
  const first = simulate(() => Promise.resolve())
  const second = secondWorld()
  expect((await first).verdict).toBe(Verdict.PASSED)
  expect(await second).toEqual(alreadyRunning)
})

test("a run starts with the usual length of a stack and gives back the one from before", async () => {
  const before = Error.stackTraceLimit
  const limits: number[] = []
  const setTo = (limit: number) => async (world: World) => {
    limits.push(Error.stackTraceLimit)
    await world.call(world.spawn("page", counter), "limit", () => (Error.stackTraceLimit = limit))
  }
  await simulate(setTo(1))
  expect(Error.stackTraceLimit).toBe(before)
  await simulate(setTo(2))
  expect(limits).toEqual([10, 10])
})

test("a program that names an unlisted global fails to build", async () => {
  const unlisted = testProgram("unlisted-global")
  await expect(unlisted).rejects.toThrow(new UnlistedGlobalError(["EventSource", "WebSocket"]))
})

test("a program that imports from the host fails to build", async () => {
  await expect(testProgram("host-import")).rejects.toThrow(
    "The program imports from the host: node:fs",
  )
})

test("a program that loads a module as it runs fails to build", async () => {
  await expect(testProgram("dynamic-import")).rejects.toThrow("import() of the host")
})

test("a method named import is no import of the host", async () => {
  const program = await testProgram<typeof importMethod>("import-method")
  const { verdict } = await simulate(async (world) => {
    const page = world.spawn("page", program)
    const read = await world.call(page, "read", ({ Archive }) => new Archive().import("a.tar"))
    expect(read).toBe("read a.tar")
  })
  expect(verdict).toBe(Verdict.PASSED)
})

test("only an actor of a browser has the browser's globals", async () => {
  const kinds: string[] = []
  await simulate(async (world) => {
    const kindOf = (name: string) => (program: typeof counterProgram) =>
      typeof program.readGlobal(name)
    const bare = world.spawn("bare", counter)
    const page = world.spawn("page", counter, () => ({
      localStorage: {},
      navigator: { locks: {} },
    }))
    for (const actor of [bare, page]) {
      kinds.push(await world.call(actor, "localStorage", kindOf("localStorage")))
      kinds.push(await world.call(actor, "navigator", kindOf("navigator")))
    }
    kinds.push(await world.call(page, "document", kindOf("document")))
  })
  expect(kinds).toEqual(["undefined", "object", "object", "object", "undefined"])
})

test("an unlisted global read through globalThis fails when it is read", async () => {
  let failure: unknown
  await simulate(async (world) => {
    const page = world.spawn("page", counter)
    await world
      .call(page, "readGlobal", (program) => program.readGlobal("WebSocket"))
      .catch((error: unknown) => (failure = error))
  })
  expect(failure).toEqual(new UnlistedGlobalError(["WebSocket"]))
})

test("an error that a program only logs fails the run", async () => {
  const { violation } = await simulate(async (world) => {
    const page = world.spawn("page", counter)
    await world.call(page, "logError", (program) => program.logError())
  })
  expect(violation).toMatchObject({
    property: WorldProperty.NO_UNHANDLED_ERROR,
    cause: "page: Error: Not sent: TypeError: no name",
  })
})

test("what a program keeps on globalThis under a symbol is its own", async () => {
  const marked: boolean[] = []
  await simulate(async (world) => {
    const [first, second] = [world.spawn("page", counter), world.spawn("page", counter)]
    const mark = async (page: typeof first) =>
      marked.push(await world.call(page, "markGlobal", (program) => program.markGlobal()))
    await mark(first)
    await mark(first)
    await mark(second)
    await world.call(first, "unmarkGlobal", (program) => program.unmarkGlobal())
    await mark(first)
  })
  expect(marked).toEqual([false, true, false, false])
})

test("a mutant whose source text is gone or repeated fails the build", async () => {
  const file = join(import.meta.dir, "programs", "counter.ts")
  const build = (find: string) =>
    buildProgram(file, { name: "stale", file, find, replace: "count += 2" })
  await expect(build("count += 3")).rejects.toThrow("Mutant stale: its source text occurs 0 times")
  await expect(build("count")).rejects.toThrow(/Mutant stale: its source text occurs \d+ times/)
})

test("several mutants apply to one program, also to the same file", async () => {
  const file = join(import.meta.dir, "programs", "counter.ts")
  const mutants = [
    { name: "from ten", file, find: "let count = 0", replace: "let count = 10" },
    { name: "by three", file, find: "count += 1", replace: "count += 3" },
  ]
  const program = await buildProgram<typeof counterProgram>(file, ...mutants)
  await simulate(async (world) => {
    const page = world.spawn("page", program)
    expect(await world.call(page, "increment", ({ increment }) => increment())).toBe(13)
  })
  const [first] = mutants
  const again = { ...first!, name: "from eleven", replace: "let count = 11" }
  await expect(buildProgram(file, first, again)).rejects.toThrow("Mutant from eleven")
})

test("a mutant of a file the program never loads fails the build", async () => {
  const entry = join(import.meta.dir, "programs", "counter.ts")
  const file = join(import.meta.dir, "programs", "ports.ts")
  const find = "return received"
  const mutant = { name: "elsewhere", file, find, replace: "return []" }
  await expect(buildProgram(entry, mutant)).rejects.toThrow("never loads its file")
  const loaded = { name: "loaded", file: entry, find: "count += 1", replace: "count += 2" }
  await expect(buildProgram(entry, loaded, mutant)).rejects.toThrow("Mutant elsewhere")
})
