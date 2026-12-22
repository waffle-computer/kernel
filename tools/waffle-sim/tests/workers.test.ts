import { expect, test } from "bun:test"
import { join } from "node:path"
import type { Actor } from "../actor.ts"
import { Browser, type BrowserOptions } from "../browser/browser.ts"
import { ENTRY_SCRIPT, ScriptFate } from "../browser/scripts.ts"
import { TICKS_PER_MS } from "../events.ts"
import { buildProgram, type Program } from "../program.ts"
import { WorldProperty } from "../properties.ts"
import { Verdict } from "../trace.ts"
import { simulate, testProgram, type Simulated } from "./simulate.ts"
import type * as pageProgram from "./programs/worker-page.ts"

type PageProgram = typeof pageProgram

const page = await testProgram<PageProgram>("worker-page")
const entry = await testProgram("worker-entry")
const DELAYS = [0, 30, 400]
const SEEDS = [1n, 2n, 3n, 4n]
const LATE = "late"

interface Site {
  readonly page: Actor
  readonly browser: Browser
  call<Result>(task: (program: PageProgram) => Result): Promise<Awaited<Result>>
  settle(): Promise<void>
  /** All that the page heard of its Worker, once nothing is under way. */
  heard(): Promise<readonly string[]>
}

/** Run `scenario` with a page that has started its Worker, and answer its last run. */
async function withWorker(
  options: BrowserOptions,
  scenario: (site: Site) => Promise<void>,
): Promise<Simulated> {
  let last: Simulated | undefined
  for (const seed of SEEDS) {
    last = await simulate(
      async (world) => {
        const workerCode = () => ({ id: "worker", program: entry })
        const browser = new Browser(world, { workerCode, ...options })
        const actor = browser.openPage("page", page)
        const call: Site["call"] = (task) => world.call(actor, "task", task)
        const settle = () =>
          new Promise<void>((resolve) => {
            world.schedule("settle", 100 * TICKS_PER_MS, resolve)
          })
        const heard = async () => {
          await settle()
          return call((program) => Array.from(program.heard))
        }
        await call((program) => program.start("echo"))
        await scenario({ page: actor as Actor, browser, call, settle, heard })
      },
      { seed, delays: DELAYS },
    )
  }
  return last!
}

test("new Worker() starts the site's code, which hears its owner on its global scope", async () => {
  const asked: unknown[] = []
  const workerCode = (url: string, options: WorkerOptions | undefined) => {
    asked.push([url, options?.name])
    return { id: "worker", program: entry }
  }
  const { verdict } = await withWorker({ workerCode }, async ({ call, heard }) => {
    await call((program) => program.tell("one", "two"))
    expect(await heard()).toEqual(["echo one", "echo two"])
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(asked[0]).toEqual(["https://site.invalid/worker.js", "echo"])
})

test("a suite can listen to what a Worker and its owner say", async () => {
  let talk: string[] = []
  const workerWatch = {
    told: (client: string, message: unknown) => void talk.push(`${client} < ${String(message)}`),
    said: (client: string, message: unknown) => void talk.push(`${client} > ${String(message)}`),
  }
  await withWorker({ workerWatch }, async ({ call, heard }) => {
    talk = []
    await call((program) => program.tell("one"))
    await heard()
    expect(talk).toEqual(["worker#1 < one", "worker#1 > echo one"])
  })
})

test("messages wait for a Worker whose first script is late", async () => {
  const scriptFate = (_client: string, script: string) =>
    script === ENTRY_SCRIPT ? ScriptFate.HOLD : ScriptFate.ARRIVE
  await withWorker({ scriptFate }, async ({ browser, call, heard }) => {
    await call((program) => program.tell("one", "two"))
    expect(await heard()).toEqual([])
    const [script, ...others] = browser.heldScripts()
    expect(others).toEqual([])
    expect(script).toMatchObject({ client: "worker#1", script: ENTRY_SCRIPT })
    script!.settle(ScriptFate.ARRIVE)
    expect(await heard()).toEqual(["echo one", "echo two"])
  })
})

test("a Worker whose first script fails tells its owner and is gone", async () => {
  const scriptFate = () => ScriptFate.FAIL
  await withWorker({ scriptFate }, async ({ page: owner, browser, call, heard }) => {
    await call((program) => program.tell("one"))
    expect(await heard()).toEqual(["error: "])
    expect(browser.workersOf(owner).map(({ alive }) => alive)).toEqual([false])
  })
})

test("a script that a Worker imports can fail, and arrives when it is asked for again", async () => {
  let failures = 0
  const scriptFate = (_client: string, script: string) => {
    if (script !== LATE || failures > 0) return ScriptFate.ARRIVE
    failures += 1
    return ScriptFate.FAIL
  }
  await withWorker({ scriptFate }, async ({ call, heard }) => {
    failures = 0
    await call((program) => program.tell("load"))
    expect(await heard()).toEqual(["TypeError: Failed to fetch dynamically imported module: late"])
    await call((program) => program.tell("load", "load"))
    expect((await heard()).slice(1)).toEqual(["late 1", "late 1"])
  })
})

test("the scripts of a Worker that was stopped are not waited for", async () => {
  const scriptFate = (_client: string, script: string) =>
    script === LATE ? ScriptFate.HOLD : ScriptFate.ARRIVE
  await withWorker({ scriptFate }, async ({ browser, call, settle, heard }) => {
    await call((program) => program.tell("load"))
    await settle()
    const [held] = browser.heldScripts()
    expect(held).toMatchObject({ client: "worker#1", script: LATE })
    await call((program) => program.stop())
    await settle()
    expect(browser.heldScripts()).toEqual([])
    held!.settle(ScriptFate.ARRIVE)
    expect(await heard()).toEqual([])
  })
})

test("an error that a Worker does not catch reaches its owner when it was expected", async () => {
  const errors: string[] = []
  const workerError = (client: string, error: unknown) => {
    errors.push(`${client}: ${String(error)}`)
    return true
  }
  const { verdict } = await withWorker({ workerError }, async ({ call, heard }) => {
    await call((program) => program.tell("throw", "one"))
    const talk = await heard()
    expect(talk.toSorted()).toEqual(["echo one", "error: Uncaught Error: the Worker broke"])
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(errors[0]).toBe("worker#1: Error: the Worker broke")
})

test("any other error of a Worker fails the run", async () => {
  const { verdict, violation } = await withWorker({}, async ({ call, settle }) => {
    await call((program) => program.tell("throw"))
    await settle()
  })
  expect(verdict).toBe(Verdict.FAILED)
  expect(violation).toMatchObject({
    property: WorldProperty.NO_UNHANDLED_ERROR,
    cause: "worker: Error: the Worker broke",
    detail: expect.stringMatching(/, in fail < /),
  })
})

test("digests and compiled modules come in events of their own", async () => {
  const { lines } = await withWorker({}, async ({ call }) => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    expect(await call((program) => program.digest("abc"))).toBe(abc)
    expect(await call((program) => program.compile(0, 97, 115, 109, 1, 0, 0, 0))).toBe("0")
    expect(await call((program) => program.compile(1, 2, 3))).toBe("CompileError")
  })
  const kinds = lines.join("\n")
  expect(kinds).toContain('"kind":"crypto.subtle.digest"')
  expect(kinds).toContain('"kind":"WebAssembly.compile"')
})

test("what a program logs is in the trace", async () => {
  const { lines } = await withWorker({}, ({ call }) => call((program) => program.say("hello")))
  expect(lines.join("\n")).toContain('{"console":"warn","says":"the page says hello"}')
})

test("a program can have one file stand in for another", async () => {
  const program = (name: string) => join(import.meta.dir, "programs", `${name}.ts`)
  const standIn = { file: program("late"), by: program("stand-in") }
  const other: Program = await buildProgram(program("worker-entry"), undefined, [standIn])
  const workerCode = () => ({ id: "worker", program: other })
  await withWorker({ workerCode }, async ({ call, heard }) => {
    await call((page) => page.tell("load"))
    expect(await heard()).toEqual(["stood in"])
  })
})
