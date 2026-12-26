/** Programs from a URL whose server or network fails, as `docs/guides/configure-program-loading.md` says it ends. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { installPrograms } from "../../../kernel/page/api/catalog.ts"
import type { ProgramPackage } from "../../../kernel/page/types/programs.ts"
import {
  endWorlds,
  failureOf,
  one,
  tell,
  toolBehaviours,
  until,
  WASM,
  World,
} from "../../kernel/page/api/catalog/world.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const URL_OF_TOOL = new URL("http://programs.test/tool.wasm")
const HTML = new TextEncoder().encode("<!doctype html>")
const TOO_LONG = new Uint8Array(WASM.length + 1)

/** A body that has a piece only for somebody who reads, so that each read of it counts. */
class Body {
  reads = 0
  cancels = 0
  readonly stream: ReadableStream<Uint8Array>
  constructor(pieces: readonly Uint8Array[], onCancel?: () => Promise<void>) {
    const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      const piece = pieces[this.reads++]
      if (piece) controller.enqueue(piece)
      else controller.close()
    }
    const cancel = (): Promise<void> | undefined => {
      this.cancels++
      return onCancel?.()
    }
    this.stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
  }
}
let spy: { mockRestore(): void } | undefined
afterEach(async () => {
  await endWorlds()
  spy?.mockRestore()
  spy = undefined
})
type Answer = (signal: AbortSignal) => Response | Promise<Response>
/** Each request gets the next answer. Whoever asks once more fails the test. */
function serve(...answers: readonly Answer[]) {
  const seen = { asked: 0 }
  const fetching = async (_: unknown, init?: RequestInit): Promise<Response> =>
    answers[seen.asked++]!(init!.signal!)
  spy = spyOn(globalThis, "fetch").mockImplementation(fetching as typeof fetch)
  return seen
}
const program: Answer = () => new Response(WASM.slice())
const from = (wasm: URL, more: object = {}): ProgramPackage =>
  one("tool", { source: undefined, wasm, aliases: ["/usr/bin/tool"], ...more })
/** The program is there, and nobody has asked for it yet. */
async function installed(more?: object) {
  const world = new World(toolBehaviours(tell))
  await world.runtime.programs.onDemand(from(URL_OF_TOOL, more))
  const { programs } = world.runtime
  return { world, programs, tool: programs.get("tool")! }
}

test.each([403, 404, 500])(
  "an answer with status %i is closed unread, and the error says where it came from",
  async (status) => {
    const body = new Body([HTML], () => Promise.reject(new Error("cannot close")))
    const seen = serve(() => new Response(body.stream, { status }), program)
    const { programs, tool } = await installed()
    const error = await failureOf(programs.preload("tool"))
    expect(String(error)).toContain(`${URL_OF_TOOL}`)
    expect(String(error)).toContain(`${status}`)
    expect(tool.state).toEqual({ kind: "error", error })
    expect([seen.asked, body.reads, body.cancels]).toEqual([1, 0, 1])
    await programs.preload("tool")
    expect([seen.asked, tool.state.kind]).toEqual([2, "loaded"])
  },
)
test("an answer that says it is too long is closed unread, and a later one can work", async () => {
  const body = new Body([WASM])
  const headers = { "Content-Length": `${TOO_LONG.length}` }
  const seen = serve(() => new Response(body.stream, { headers }), program)
  const { programs, tool } = await installed({ maxDownloadBytes: WASM.length })
  const error = await failureOf(programs.preload("tool"))
  expect(error).toBeInstanceOf(RangeError)
  expect(tool.state).toEqual({ kind: "error", error })
  expect([body.reads, body.cancels]).toEqual([0, 1])
  await programs.preload("tool")
  expect([seen.asked, tool.state.kind]).toEqual([2, "loaded"])
})
test.each([
  ["no length", {}],
  ["a length that is no number", { "Content-Length": "many" }],
])(
  "bytes are counted for an answer with %s, and the next try may use another name",
  async (_, headers) => {
    const body = new Body([TOO_LONG.subarray(0, 5), TOO_LONG.subarray(5), WASM])
    const seen = serve(() => new Response(body.stream, { headers }), program)
    const { world, programs, tool } = await installed({ maxDownloadBytes: WASM.length })
    const error = await failureOf(programs.preload("/bin/tool"))
    expect(error).toBeInstanceOf(RangeError)
    expect(String(error)).toContain(`${WASM.length} bytes: ${URL_OF_TOOL}`)
    // Nobody reads the piece after the one that was too much.
    expect([body.reads, body.cancels, tool.state.kind]).toEqual([2, 1, "error"])
    expect(await world.print("/usr/bin/tool")).toBe("/usr/bin/tool")
    expect(await world.print("/bin/tool")).toBe("/bin/tool")
    expect([seen.asked, tool.state.kind]).toEqual([2, "loaded"])
  },
)
test("a network error reaches the page as it was, and nothing asks again by itself", async () => {
  const gone = new TypeError("the network is gone", { cause: new DOMException("", "AbortError") })
  const seen = serve(() => Promise.reject(gone), program)
  const { programs, tool } = await installed()
  const [first, second] = [programs.preload("tool"), tool.preload()]
  expect(await failureOf(first)).toBe(gone)
  expect(await failureOf(second)).toBe(gone)
  expect(tool.state).toEqual({ kind: "error", error: gone })
  expect(seen.asked).toBe(1)
  await programs.preload("tool")
  expect([seen.asked, tool.state.kind]).toEqual([2, "loaded"])
})
test("a line that breaks keeps its error, also when the body can't be closed", async () => {
  const broken = new Error("the line broke")
  const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void =>
    controller.error(broken)
  const cancel = (): Promise<void> => Promise.reject(new Error("cannot close"))
  serve(() => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })))
  const { programs, tool } = await installed()
  expect(await failureOf(programs.preload("tool"))).toBe(broken)
  expect(tool.state).toEqual({ kind: "error", error: broken })
})
test("a removal ends the one read that several wait for", async () => {
  const reading = Promise.withResolvers<void>()
  let heard: AbortSignal | undefined
  let cancels = 0
  const pull = (): Promise<never> => {
    reading.resolve()
    return new Promise(() => {})
  }
  const stream = new ReadableStream({ pull, cancel: () => void cancels++ }, { highWaterMark: 0 })
  const seen = serve((signal) => {
    heard = signal
    return new Response(stream)
  })
  const { world, programs, tool } = await installed()
  const waiting = [programs.preload("tool"), tool.preload(), programs.preload("/usr/bin/tool")]
  const failures = Promise.all(waiting.map(failureOf))
  await reading.promise
  await tool.remove()
  for (const failure of await failures) expect(failure).toBeInstanceOf(Error)
  expect([seen.asked, cancels, heard!.aborted, tool.state.kind]).toEqual([1, 1, true, "removed"])
  expect(await world.exit("/bin/tool")).toMatchObject({ error: "ENOENT" })
})
test("a server that never answers hears that the program is removed", async () => {
  const asked = Promise.withResolvers<void>()
  const left = Promise.withResolvers<void>()
  using server = Bun.serve({
    port: 0,
    fetch({ signal }) {
      signal.addEventListener("abort", () => left.resolve())
      asked.resolve()
      return new Promise<Response>(() => {})
    },
  })
  const world = new World()
  const { programs } = world.runtime
  await programs.onDemand(from(new URL("/tool.wasm", server.url)))
  const loading = failureOf(programs.preload("tool"))
  await asked.promise
  await programs.get("tool")!.remove()
  expect(await loading).toBeInstanceOf(Error)
  await left.promise
})
test("a page of HTML is no program: its preload fails, and a later one can work", async () => {
  const seen = serve(() => new Response(HTML), program)
  const { world, programs, tool } = await installed()
  const error = await failureOf(programs.preload("tool"))
  expect(String(error)).toContain("/bin/tool")
  expect(tool.state).toEqual({ kind: "error", error })
  await programs.preload("tool")
  expect([seen.asked, tool.state.kind]).toEqual([2, "loaded"])
  expect(await world.print("/bin/tool")).toBe("/bin/tool")
})
test("a preload and a first run that come together ask once, and only the run starts a program", async () => {
  const gate = Promise.withResolvers<Response>()
  const seen = serve(() => gate.promise)
  const { world, programs } = await installed()
  const loading = programs.preload("tool")
  await until(() => seen.asked > 0)
  const run = world.print("/usr/bin/tool", ["a"])
  gate.resolve(new Response(WASM.slice()))
  await loading
  expect(await run).toBe("/usr/bin/tool a")
  await programs.preload("tool", "/usr/bin/tool")
  expect([seen.asked, world.started]).toEqual([1, ["/usr/bin/tool"]])
})
test("a limit that is no positive whole number is refused, and nothing is asked", async () => {
  const seen = serve()
  const world = new World()
  for (const maxDownloadBytes of [-1, Number.NaN, Infinity]) {
    const install = installPrograms(world.runtime, [from(URL_OF_TOOL, { maxDownloadBytes })])
    expect(await failureOf(install)).toBeInstanceOf(RangeError)
    expect(await world.mode("/bin/tool")).toBeUndefined()
  }
  expect(seen.asked).toBe(0)
})
