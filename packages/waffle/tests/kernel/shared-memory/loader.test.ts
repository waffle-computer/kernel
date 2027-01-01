import { expect, test } from "bun:test"
import { RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { exchangeLoader } from "../../../kernel/shared-memory/exchange/loader.ts"
import { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
import { kernelOfAnotherBuild } from "../page/old-kernel.ts"
import { copy, page, scene } from "./fixture.ts"

const WASM = { headers: { "Content-Type": "application/wasm" } } as const

test("a Worker requests exchange on first use, shares the download and can retry a refusal", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      if (requests.length === 1) return new Response(null, { status: 404 })
      const file = Bun.file(new URL("../../../kernel/core/exchange.wasm", import.meta.url))
      return new Response(file, WASM)
    },
  })
  try {
    const load = exchangeLoader(new URL("/runtime/", server.url))
    expect(requests).toEqual([])
    const first = load()
    expect(load()).toBe(first)
    await expect(first).rejects.toMatchObject({ reason: RuntimeFileFailure.REFUSED, status: 404 })
    const [bind, again] = await Promise.all([load(), load()])
    expect(again).toBe(bind)
    expect(await load()).toBe(bind)
    expect(requests).toEqual(["/runtime/exchange.wasm", "/runtime/exchange.wasm"])

    const { guest, map, data, file } = scene()
    const run = bind(guest, { room: page })
    data[copy] = 71
    expect(run.exchange(map, file)).toBe(1n)
    expect(file.data[0]).toBe(71)
  } finally {
    await server.stop(true)
  }
})

test("an exchange of another build is refused, and the next request gets the right one", async () => {
  const other = await kernelOfAnotherBuild(EXCHANGE_FILE)
  const own = Bun.file(new URL(`../../../kernel/core/${EXCHANGE_FILE}`, import.meta.url))
  let given: Uint8Array<ArrayBuffer> | typeof own = other
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(given, WASM),
  })
  try {
    const load = exchangeLoader(server.url)
    await expect(load()).rejects.toMatchObject({
      reason: RuntimeFileFailure.OTHER_VERSION,
      status: 200,
      cause: { message: expect.stringContaining("another build") },
    })
    given = own
    expect(await load()).toBeFunction()
  } finally {
    await server.stop(true)
  }
})
