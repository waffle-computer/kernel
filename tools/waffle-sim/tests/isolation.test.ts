import { expect, test } from "bun:test"
import { join } from "node:path"
import { UnlistedGlobalError } from "../allowlist.ts"
import { TICKS_PER_MS } from "../events.ts"
import { buildProgram } from "../program.ts"
import { Verdict } from "../trace.ts"
import { simulate, testProgram } from "./simulate.ts"
import type * as asyncProgram from "./programs/async.ts"
import type * as counterProgram from "./programs/counter.ts"
import type * as importMethod from "./programs/import-method.ts"

const counter = await testProgram<typeof counterProgram>("counter")
const listener = await testProgram<typeof asyncProgram>("async")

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

// The engine may keep a signal from `any` until it is aborted, and with it all that its listeners see.
test("a signal from `AbortSignal.any` ends with its actor, and no listener hears of it", async () => {
  const heard: string[] = []
  const signals: AbortSignal[] = []
  await simulate(async (world) => {
    for (const id of ["killed", "finished"]) {
      const page = world.spawn(id, listener)
      const hear = () => void heard.push(id)
      signals.push(await world.call(page, "listen", (program) => program.listenForever(hear)))
      if (id === "killed") world.kill(page)
    }
  })
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
  expect(heard).toEqual([])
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

test("a program that names an unlisted global fails to build", async () => {
  const unlisted = testProgram("unlisted-global")
  await expect(unlisted).rejects.toThrow(new UnlistedGlobalError(["EventSource", "Notification"]))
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
      .call(page, "readGlobal", (program) => program.readGlobal("Notification"))
      .catch((error: unknown) => (failure = error))
  })
  expect(failure).toEqual(new UnlistedGlobalError(["Notification"]))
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

test("a mutant of a file the program never loads fails the build", async () => {
  const entry = join(import.meta.dir, "programs", "counter.ts")
  const file = join(import.meta.dir, "programs", "ports.ts")
  const find = "return received"
  const mutant = { name: "elsewhere", file, find, replace: "return []" }
  await expect(buildProgram(entry, mutant)).rejects.toThrow("never loads its file")
})
