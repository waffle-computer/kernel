import { afterEach, expect, spyOn, test } from "bun:test"
import { RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { exchangeLoader } from "../../../kernel/shared-memory/exchange/loader.ts"
import { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
import { kernelOfAnotherBuild } from "../page/old-kernel.ts"
import { copy, page, scene } from "./fixture.ts"

const SITE = new URL("https://site.example/runtime/")
const [CACHE, PAST_CACHE] = ["default", "reload"] as const
type Answer = () => Response

const wasm = (body: BodyInit): Response =>
  new Response(body, { headers: { "Content-Type": "application/wasm" } })
const own: Answer = () =>
  wasm(Bun.file(new URL(`../../../kernel/core/${EXCHANGE_FILE}`, import.meta.url)))
const refused: Answer = () => new Response(null, { status: 404 })
const overloaded: Answer = () => new Response(null, { status: 503 })
const appPage: Answer = () =>
  new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } })
const other = await kernelOfAnotherBuild(EXCHANGE_FILE)
const ofAnotherBuild: Answer = () => wasm(other)

/** A browser with its cache, in front of a server. It keeps whatever the server says for as long as it likes. */
class Browser {
  /** What the server has now. */
  has: Answer
  /** How each request goes to the cache. */
  readonly asked: RequestCache[] = []
  private readonly kept = new Map<string, Answer>()
  private readonly fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (address: unknown, { cache = CACHE }: RequestInit = {}): Promise<Response> => {
        const url = String(address)
        expect(url).toBe(new URL(EXCHANGE_FILE, SITE).href)
        this.asked.push(cache)
        const kept = cache === CACHE ? this.kept.get(url) : undefined
        const answer = kept ?? this.has
        this.kept.set(url, answer)
        return answer()
      },
      { preconnect: () => {} },
    ),
  )
  constructor(has: Answer, before?: Answer) {
    this.has = has
    if (before) this.kept.set(new URL(EXCHANGE_FILE, SITE).href, before)
  }
  end(): void {
    this.fetches.mockRestore()
  }
}
let browser: Browser
afterEach(() => browser.end())

test("a Worker requests exchange on first use, shares the download and can retry a refusal", async () => {
  browser = new Browser(refused)
  const load = exchangeLoader(SITE)
  expect(browser.asked).toEqual([])
  const first = load()
  expect(load()).toBe(first)
  await expect(first).rejects.toMatchObject({ reason: RuntimeFileFailure.REFUSED, status: 404 })
  expect(browser.asked).toEqual([CACHE, PAST_CACHE])
  browser.has = own
  const [bind, again] = await Promise.all([load(), load()])
  expect(again).toBe(bind)
  expect(await load()).toBe(bind)
  expect(browser.asked).toEqual([CACHE, PAST_CACHE, PAST_CACHE])

  const { guest, map, data, file } = scene()
  const run = bind(guest, { room: page })
  data[copy] = 71
  expect(run.exchange(map, file)).toBe(1n)
  expect(file.data[0]).toBe(71)
})

test("an exchange of another build is refused when the server has no other, and the next request gets the right one", async () => {
  browser = new Browser(ofAnotherBuild)
  const load = exchangeLoader(SITE)
  await expect(load()).rejects.toMatchObject({
    reason: RuntimeFileFailure.OTHER_VERSION,
    status: 200,
    cause: { message: expect.stringContaining("another build") },
  })
  expect(browser.asked).toEqual([CACHE, PAST_CACHE])
  browser.has = own
  expect(await load()).toBeFunction()
})

test.each([
  { what: "the file of another build", before: ofAnotherBuild },
  { what: "the app's page", before: appPage },
  { what: "that there is no such file", before: refused },
])("the browser has kept $what, and the first mapping in each Worker works", async ({ before }) => {
  browser = new Browser(own, before)
  expect(await exchangeLoader(SITE)()).toBeFunction()
  expect(browser.asked).toEqual([CACHE, PAST_CACHE])
  browser.end()
  // Another Worker has started to load when the browser still had that.
  browser = new Browser(own, before)
  const loads = [exchangeLoader(SITE), exchangeLoader(SITE)]
  for (const bind of await Promise.all(loads.map((load) => load()))) expect(bind).toBeFunction()
  expect(await exchangeLoader(SITE)()).toBeFunction()
})

test("an answer that may be right the next time is asked for twice, and not once more for being wrong", async () => {
  browser = new Browser(overloaded)
  await expect(exchangeLoader(SITE)()).rejects.toMatchObject({
    reason: RuntimeFileFailure.REFUSED,
    status: 503,
  })
  expect(browser.asked).toEqual([CACHE, PAST_CACHE])
})
