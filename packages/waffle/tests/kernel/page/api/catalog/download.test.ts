/** Programs that come from a URL, from a server that answers as badly as servers do. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { piecesOf } from "../../../../../kernel/late/program-response.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { download, downloadOf } from "../../../../../kernel/page/api/catalog/download.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { endWorlds, failureOf, one, settle, tell, until, WASM, World } from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const URL_OF_TOOL = new URL("http://programs.test/tool.wasm")
const MIB = 1024 * 1024
const FAILED = { kind: "start-failed", error: "EIO" }

/** Plays the network for one test. */
class Site {
  asked = 0
  cancelled = 0
  constructor(private readonly answer: (site: Site, signal: AbortSignal) => Promise<Response>) {
    const fetching = async (_: unknown, init?: RequestInit): Promise<Response> => {
      this.asked++
      return this.answer(this, init!.signal!)
    }
    spy = spyOn(globalThis, "fetch").mockImplementation(fetching as typeof fetch)
  }
  /** A body that says when it was cancelled. It stays open unless `isWhole`. */
  body(parts: readonly Uint8Array[], isWhole = true, onCancel?: () => Promise<void>) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part)
        if (isWhole) controller.close()
      },
      cancel: () => {
        this.cancelled++
        return onCancel?.()
      },
    })
  }
}
let spy: { mockRestore(): void } | undefined
afterEach(async () => {
  await endWorlds()
  spy?.mockRestore()
})

const tool = (more: object = {}): ProgramPackage =>
  one("tool", { source: undefined, wasm: URL_OF_TOOL, ...more })
const install = (world: World, more?: object) => installPrograms(world.runtime, [tool(more)])
const make = (): World => new World({ "/bin/tool": tell })
const lengthOf = (bytes: number): ResponseInit => ({ headers: { "Content-Length": `${bytes}` } })

test("bytes that come in pieces make the same program, also with empty ones", async () => {
  const none = new Uint8Array(0)
  const pieces = Array.from(WASM, (byte) => new Uint8Array([byte])).flatMap((piece) => [
    none,
    piece,
  ])
  const site = new Site(async (site) => new Response(site.body(pieces)))
  const world = make()
  await install(world)
  expect(site.asked).toBe(0)
  expect(await world.exit("/bin/missing")).toMatchObject({ error: "ENOENT" })
  expect(site.asked).toBe(0)
  expect(await world.exit("/bin/tool")).toMatchObject({ code: 0 })
  expect(await world.runtime.filesystem.readFile("/bin/tool")).toEqual(WASM)
  expect(site.asked).toBe(1)
})
test("a response that says it is too long is closed before anybody reads it", async () => {
  const site = new Site(
    async (site) =>
      new Response(
        site.body([], false, () => Promise.reject(new Error("cannot close"))),
        lengthOf(256 * MIB + 1),
      ),
  )
  const world = make()
  await world.runtime.programs.onDemand(tool())
  const error = await failureOf(world.runtime.programs.preload("tool"))
  expect(error).toBeInstanceOf(RangeError)
  expect(String(error)).toContain(`exceeds ${256 * MIB} bytes`)
  expect([site.asked, site.cancelled]).toEqual([1, 1])
})
test("a limit counts the bytes that come, whatever the response says", async () => {
  const cases = [
    [WASM.length, true],
    [WASM.length - 1, false],
  ] as const
  for (const [maxDownloadBytes, works] of cases) {
    const site = new Site(
      async (site) =>
        new Response(site.body([WASM.subarray(0, 4), WASM.subarray(4)], works), lengthOf(1)),
    )
    const world = make()
    const errors: string[] = []
    await installPrograms(world.runtime, [tool({ maxDownloadBytes })], {
      onLoad: (_, state) => void (state.kind === "error" && errors.push(String(state.error))),
    })
    expect(await world.exit("/bin/tool")).toMatchObject(works ? { code: 0 } : FAILED)
    const tooLong = `RangeError: Program download exceeds ${maxDownloadBytes} bytes: ${URL_OF_TOOL}`
    expect(errors).toEqual(works ? [] : [tooLong])
    expect(site.cancelled).toBe(works ? 0 : 1)
    // A page has one runtime at a time.
    await world.runtime.dispose()
  }
})
test("nothing is asked twice without a new start, and then it can work", async () => {
  const answers: readonly (() => Response)[] = [
    () => new Response("not here", { status: 404 }),
    () => new Response("later", { status: 503 }),
    () => {
      throw new TypeError("the network is gone", { cause: new DOMException("", "AbortError") })
    },
    () => new Response(WASM.slice()),
  ]
  const site = new Site(async ({ asked }) => answers[asked - 1]!())
  const world = make()
  await install(world)
  for (let failures = 1; failures < answers.length; failures++) {
    expect(await world.exit("/bin/tool")).toMatchObject(FAILED)
    await settle()
    expect(site.asked).toBe(failures)
  }
  expect(await world.exit("/bin/tool")).toMatchObject({ code: 0 })
})
test("a failure in the middle keeps its own error", async () => {
  const broken = new Error("the line broke")
  new Site(async () => {
    let pulls = 0
    const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      if (pulls++ > 0) throw broken
      controller.enqueue(WASM.subarray(0, 4))
    }
    return new Response(new ReadableStream({ pull }))
  })
  const world = make()
  await world.runtime.programs.onDemand(tool())
  expect(await failureOf(world.runtime.programs.preload("tool"))).toBe(broken)
})
test("a removal closes the download, and waits until it is closed", async () => {
  const closing = Promise.withResolvers<void>()
  const site = new Site(
    async (site) => new Response(site.body([WASM.subarray(0, 4)], false, () => closing.promise)),
  )
  const world = make()
  const { programs } = world.runtime
  await programs.onDemand(tool())
  const loading = failureOf(programs.preload("tool"))
  await until(() => site.asked > 0)
  await settle()
  let isGone = false
  const gone = programs
    .get("tool")!
    .remove()
    .then(() => (isGone = true))
  await settle()
  expect([site.cancelled, isGone]).toEqual([1, false])
  closing.resolve()
  expect(await loading).toBeInstanceOf(Error)
  await gone
})
test("a removal ends a request that has no answer yet, also one that comes anyway", async () => {
  const late = Promise.withResolvers<Response>()
  const answers = [
    (_: Site, signal: AbortSignal) =>
      new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason as Error)),
      ),
    () => late.promise,
  ]
  const site = new Site((site, signal) => answers[site.asked - 1]!(site, signal))
  const world = make()
  const { programs } = world.runtime
  for (const isLate of [false, true]) {
    await programs.onDemand(tool())
    const loading = failureOf(programs.preload("tool"))
    const before = site.asked
    await until(() => site.asked > before)
    const gone = programs.get("tool")!.remove()
    await settle()
    if (isLate) late.resolve(new Response(site.body([WASM], false)))
    expect(await loading).toBeInstanceOf(Error)
    await gone
  }
  expect(site.cancelled).toBe(1)
})
test("the end of the runtime closes a download", async () => {
  const site = new Site(async (site) => new Response(site.body([WASM.subarray(0, 4)], false)))
  const world = make()
  await install(world)
  const run = failureOf(world.exit("/bin/tool"))
  await until(() => site.asked > 0)
  await world.runtime.dispose()
  expect(await run).toBeInstanceOf(Error)
  expect(site.cancelled).toBe(1)
})
test("a start that somebody stops leaves the download to a preload that waits too", async () => {
  const gate = Promise.withResolvers<void>()
  const site = new Site(async () => {
    await gate.promise
    return new Response(WASM.slice())
  })
  const world = make()
  const { programs } = world.runtime
  await programs.onDemand(tool())
  const loading = programs.preload("tool")
  const command = world.runtime.spawn("/bin/tool")
  await until(() => site.asked > 0)
  void command.kill()
  gate.resolve()
  await loading
  expect(programs.get("tool")!.state.kind).toBe("loaded")
  await command.result
})

test.each([
  ["as the response says", 48],
  ["more than it says, as with a compressed file", 20],
  ["fewer than it says", 60],
  ["and it says nothing", undefined],
  ["and it says nonsense", "many"],
])("all bytes come, %s, in a buffer of just their size", async (_what, said) => {
  const all = Uint8Array.from({ length: 48 }, (_, at) => at)
  const pieces = [all.subarray(0, 12), all.subarray(12, 12), all.subarray(12, 30), all.subarray(30)]
  const headers: Record<string, string> = said === undefined ? {} : { "Content-Length": `${said}` }
  new Site(async (site) => new Response(site.body(pieces), { headers }))
  const bytes = await download(downloadOf(URL_OF_TOOL), new AbortController().signal)
  expect(bytes).toEqual(all)
  expect(bytes.buffer.byteLength).toBe(all.length)
})
test.each([
  ["Uint8Array", new Uint8Array(MIB)],
  // Its `slice` makes no copy.
  ["Buffer", Buffer.alloc(MIB)],
])(
  "a program that an app has among other bytes in a %s goes to the Worker without those",
  async (_, around) => {
    around.set(WASM, 8)
    const source = async (): Promise<Uint8Array> => around.subarray(8, 8 + WASM.length)
    const world = make()
    await world.runtime.programs.preload(one("tool", { source }))
    expect(world.sent).toEqual([WASM.length])
    expect(await world.exit("/bin/tool")).toMatchObject({ code: 0 })
  },
)

test("one large response chunk is inspected in smaller views without copying its buffer", async () => {
  const bytes = new Uint8Array(MIB + 1)
  const reader = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array())
      controller.enqueue(bytes)
      controller.close()
    },
  }).getReader()
  const read = piecesOf(reader)
  let size = 0
  for (let piece = await read(); piece; piece = await read()) {
    if (!piece.length) continue
    expect(piece.buffer).toBe(bytes.buffer)
    expect(piece.byteOffset).toBe(size)
    expect(piece.length).toBeLessThan(bytes.length)
    size += piece.length
  }
  expect(size).toBe(bytes.length)
})
