/** The page's part of the tool for `fork`: one request for all who wait, and an answer whatever becomes of it. */
import { afterEach, expect, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { EIO } from "../../../kernel/abi/wire.ts"
import { ForkTool } from "../../../kernel/page/fork-tool.ts"
import type { ToolAnswer, ToolRequest } from "../../../kernel/worker/fork-tool.ts"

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
  const tool = new ForkTool({ url, onError: (error) => told.push(error), limitMs: LIMIT_MS })
  const newWorker = (): Worker => {
    const worker = new EventTarget() as Worker
    tool.serve(worker)
    return worker
  }
  return { tool, told, requests, newWorker, url }
}
function ask(worker: Worker): { readonly port: MessagePort; readonly answer: Promise<ToolAnswer> } {
  const { port1, port2 } = new MessageChannel()
  const answer = new Promise<ToolAnswer>((resolve) => {
    port1.onmessage = ({ data }: MessageEvent<ToolAnswer>) => {
      port1.close()
      resolve(data)
    }
  })
  const data: ToolRequest = { forkTool: port2 }
  worker.dispatchEvent(new MessageEvent("message", { data }))
  return { port: port1, answer }
}

test("all who wait get the same tool, and so does one who comes later", async () => {
  const { requests, newWorker, told } = scene(right)
  const answers = await Promise.all([newWorker(), newWorker()].map((worker) => ask(worker).answer))
  answers.push(await ask(newWorker()).answer)
  for (const answer of answers) expect(answer).toHaveProperty("module")
  expect(requests).toHaveLength(1)
  expect(told).toEqual([])
})
test("a failure is told once, and the next one asks again", async () => {
  const { requests, newWorker, told, url } = scene(missing, right)
  const failed = await Promise.all([newWorker(), newWorker()].map((worker) => ask(worker).answer))
  expect(failed).toEqual([{ errno: EIO }, { errno: EIO }])
  expect(told).toEqual([new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status: 404 })])
  expect(await ask(newWorker()).answer).toHaveProperty("module")
  expect(requests).toHaveLength(2)
})
test("another module is not taken for the tool", async () => {
  const { newWorker, told } = scene(another, right)
  expect(await ask(newWorker()).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ reason: RuntimeFileFailure.INVALID, status: 200 }])
  expect(await ask(newWorker()).answer).toHaveProperty("module")
})
for (const [what, answers] of [
  ["says nothing", [silent]],
  ["says nothing the second time", [busy, silent]],
] as const)
  test(`a server that ${what} is given up after one limit`, async () => {
    const { newWorker, told, requests } = scene(...answers)
    expect(await ask(newWorker()).answer).toEqual({ errno: EIO })
    expect(told).toMatchObject([
      { reason: RuntimeFileFailure.UNREACHABLE, cause: { name: "DownloadTimeout" } },
    ])
    expect(requests).toHaveLength(answers.length)
  })
test("one that stays hears of the failure when another one has left", async () => {
  const { newWorker, told, requests } = scene(silent)
  const [leaves, stays] = [ask(newWorker()), ask(newWorker())]
  while (requests.length === 0) await Bun.sleep(1)
  leaves.port.postMessage(undefined)
  expect(await stays.answer).toEqual({ errno: EIO })
  expect(told).toHaveLength(1)
  expect(requests).toHaveLength(1)
})
for (const [who, leave] of [
  ["the program", ({ port }: ReturnType<typeof ask>) => port.postMessage(undefined)],
  ["its Worker", (_: unknown, tool: ForkTool, worker: Worker) => tool.forget(worker)],
] as const)
  test(`a request is given up without a word when ${who} is gone`, async () => {
    const { tool, requests, newWorker, told } = scene(silent, right)
    const worker = newWorker()
    const asked = ask(worker)
    while (requests.length === 0) await Bun.sleep(1)
    leave(asked, tool, worker)
    // Longer than the limit, which would be an error.
    await Bun.sleep(LIMIT_MS * 2)
    expect(told).toEqual([])
    expect(await ask(newWorker()).answer).toHaveProperty("module")
  })
