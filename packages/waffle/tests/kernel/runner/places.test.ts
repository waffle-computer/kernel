import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fetchedSource } from "./places.ts"

const SOURCE = "int main(void) { return 0; }"
const sha256 = new Bun.CryptoHasher("sha256").update(SOURCE).digest("hex")

async function fixture(reply: (attempt: number) => Response) {
  const cache = await mkdtemp(join(tmpdir(), "kernel-sources-"))
  const pauses: number[] = []
  const pause = async (ms: number): Promise<void> => void pauses.push(ms)
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => reply(++requests) })
  const url = new URL("/main.c", server.url).href
  return {
    cache,
    pauses,
    requests: () => requests,
    stop: () => server.stop(true),
    get: () => fetchedSource({ url, sha256 }, { cache, pause }),
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      await rm(cache, { recursive: true, force: true })
    },
  }
}

test("a 503 followed by the pinned source fills the cache once", async () => {
  await using source = await fixture((attempt) =>
    attempt === 1 ? new Response(null, { status: 503 }) : new Response(SOURCE),
  )
  const path = await source.get()
  expect(await Bun.file(path).text()).toBe(SOURCE)
  expect(await source.get()).toBe(path)
  expect(source.requests()).toBe(2)
  expect(source.pauses).toEqual([1000])
})

test.each([503, 501])(
  "a persistent %i stops after three requests with growing pauses",
  async (status) => {
    await using source = await fixture(() => new Response(null, { status }))
    await expect(source.get()).rejects.toThrow(`main.c: ${status}`)
    expect(source.requests()).toBe(3)
    expect(source.pauses).toEqual([1000, 2000])
    expect(await readdir(source.cache)).toEqual([])
  },
)

test("a broken connection also exhausts the retry limit", async () => {
  await using source = await fixture(() => new Response(SOURCE))
  await source.stop()
  await expect(source.get()).rejects.toThrow()
  expect(source.pauses).toEqual([1000, 2000])
  expect(await readdir(source.cache)).toEqual([])
})

test.each([404, 429])("a %i fails immediately", async (status) => {
  await using source = await fixture(() => new Response(null, { status }))
  await expect(source.get()).rejects.toThrow(`main.c: ${status}`)
  expect(source.requests()).toBe(1)
  expect(source.pauses).toEqual([])
})

test("a wrong digest fails immediately and leaves no file", async () => {
  await using source = await fixture(() => new Response("wrong"))
  await expect(source.get()).rejects.toThrow(sha256)
  expect(source.requests()).toBe(1)
  expect(source.pauses).toEqual([])
  expect(await readdir(source.cache)).toEqual([])
})

test("a damaged cache entry fails verification before any new request", async () => {
  await using source = await fixture(() => new Response(SOURCE))
  const path = await source.get()
  await Bun.write(path, "damaged")
  await expect(source.get()).rejects.toThrow(sha256)
  expect(source.requests()).toBe(1)
  expect(source.pauses).toEqual([])
  expect(await readdir(source.cache)).toEqual([])
})
