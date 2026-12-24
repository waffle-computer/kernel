/** The page's part of the tool for `fork`: one request for all who wait, and an answer whatever becomes of it. */
import { afterEach, expect, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { EIO } from "../../../kernel/abi/wire.ts"
import { ForkTool } from "../../../kernel/page/fork-tool.ts"
import type { ToolAnswer, ToolReply } from "../../../kernel/worker/fork-tool.ts"

const TOOL = Bun.file(new URL("../../../interrupt/wafflify.wasm", import.meta.url))
const LIMIT_MS = 50
const silent = (): Promise<Response> => new Promise(() => {})
const missing = (): Response => new Response("", { status: 404 })
const busy = (): Response => new Response("", { status: 503 })
const right = (): Response => new Response(TOOL)
/** A module without any function. */
const EMPTY = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const another = (): Response =>
  new Response(EMPTY, { headers: { "Content-Type": "application/wasm" } })

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => server?.stop(true))

/** A page whose server gives these answers in turn. */
function scene(...answers: readonly (() => Response | Promise<Response>)[]) {
  const requests: Request[] = []
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => answers[requests.push(request) - 1]!(),
  })
  const told: unknown[] = []
  const url = new URL("/wafflify.wasm", server.url)
  const tool = new ForkTool({
    url: () => url,
    onError: (error) => told.push(error),
    limitMs: LIMIT_MS,
  })
  /** One that can only ask, and that hears of its last request. */
  let last = 0
  const ask = (): Asked => {
    const { promise, resolve } = Promise.withResolvers<ToolAnswer>()
    const forkTool = ++last
    const worker = {
      postMessage: (reply: ToolReply) => reply.forkTool === forkTool && resolve(reply.answer),
    } as unknown as Worker
    tool.hear(worker, { forkTool })
    return { answer: promise, worker, leave: () => tool.hear(worker, { forkTool, isOver: true }) }
  }
  return { tool, told, requests, ask, url }
}
interface Asked {
  readonly answer: Promise<ToolAnswer>
  readonly worker: Worker
  readonly leave: () => void
}

test("all who wait get the same tool, and so does one who comes later", async () => {
  const { requests, ask, told } = scene(right)
  const answers = await Promise.all([ask(), ask()].map(({ answer }) => answer))
  answers.push(await ask().answer)
  for (const answer of answers) expect(answer).toHaveProperty("module")
  expect(requests).toHaveLength(1)
  expect(told).toEqual([])
})
test("a failure is told once, and the next one asks again", async () => {
  const { requests, ask, told, url } = scene(missing, right)
  const failed = await Promise.all([ask(), ask()].map(({ answer }) => answer))
  expect(failed).toEqual([{ errno: EIO }, { errno: EIO }])
  expect(told).toEqual([new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status: 404 })])
  expect(await ask().answer).toHaveProperty("module")
  expect(requests).toHaveLength(2)
})
test("another module is not taken for the tool", async () => {
  const { ask, told } = scene(another, right)
  expect(await ask().answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ reason: RuntimeFileFailure.INVALID, status: 200 }])
  expect(await ask().answer).toHaveProperty("module")
})
for (const [what, answers] of [
  ["says nothing", [silent]],
  ["says nothing the second time", [busy, silent]],
] as const)
  test(`a server that ${what} is given up after one limit`, async () => {
    const { ask, told, requests } = scene(...answers)
    expect(await ask().answer).toEqual({ errno: EIO })
    expect(told).toMatchObject([
      { reason: RuntimeFileFailure.UNREACHABLE, cause: { name: "DownloadTimeout" } },
    ])
    expect(requests).toHaveLength(answers.length)
  })
test("one that stays hears of the failure when another one has left", async () => {
  const { ask, told, requests } = scene(silent)
  const [leaves, stays] = [ask(), ask()]
  while (requests.length === 0) await Bun.sleep(1)
  leaves.leave()
  expect(await stays.answer).toEqual({ errno: EIO })
  expect(told).toHaveLength(1)
  expect(requests).toHaveLength(1)
})
for (const [who, leave] of [
  ["the program", ({ leave }: Asked) => leave()],
  ["its Worker", ({ worker }: Asked, tool: ForkTool) => tool.forget(worker)],
] as const)
  test(`a request is given up without a word when ${who} is gone`, async () => {
    const { tool, requests, ask, told } = scene(silent, right)
    const asked = ask()
    while (requests.length === 0) await Bun.sleep(1)
    leave(asked, tool)
    // Longer than the limit, which would be an error.
    await Bun.sleep(LIMIT_MS * 2)
    expect(told).toEqual([])
    expect(await ask().answer).toHaveProperty("module")
  })
