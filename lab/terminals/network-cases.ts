/** Connections to other computers, and requests from the page to servers in here. */
import type { Case, Place } from "./cases.ts"
import { ENV } from "./env.ts"
import { FAR_HOST, FAR_PORT, Far } from "./far.ts"
import { answerOf, watchServers } from "./servers.ts"

const GUEST = "/usr/bin/outside"
const SERVER_PORT = 8080
const LONG_BYTES = 300_000
const WITHIN_MS = 5000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function same(got: unknown, wanted: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(wanted)) throw new Error(`got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`)
}
async function until(isSo: () => boolean): Promise<void> {
  const end = performance.now() + WITHIN_MS
  while (!isSo() && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!isSo()) throw new Error(`never: ${isSo.toString()}`)
}
/** Runs the test program on a terminal of its own, with a way out or without one. */
const guest = (place: Place, words: readonly string[], gateway = 0) => place.open([GUEST, ...words], ENV, gateway)

export const NETWORK_CASES: Record<string, Case> = {
  "connections to other computers": async (place) => {
    const outside = await place.outside()
    const far = new Far()
    const gateway = await outside.gateway(far.connect)
    const { talk, ended } = await guest(place, ["all", FAR_HOST, String(FAR_PORT)], gateway)
    const shown = await talk.see("right\r\n")
    same(shown, "outside: ")
    same(await ended, { code: 0, signal: 0 })
    // Everybody who gave a connection up, or ended it, was heard outside too.
    await until(() => far.noted.filter((note) => note === "SILENT ended").length === 1 && far.noted.filter((note) => note === "ECHO ended").length === 4)
    // It is for those who were given it, and whatever they start.
    const other = await guest(place, ["none", FAR_HOST, String(FAR_PORT)])
    await other.talk.see("outside: right\r\n")
    const child = await place.open(["/usr/bin/dash", "-c", `${GUEST} trips ${FAR_HOST} ${FAR_PORT} 3; echo over`], ENV, gateway)
    same((await child.talk.see("over\r\n")).endsWith("outside: right\r\n"), true)
    await outside.stop()
    const late = await guest(place, ["none", FAR_HOST, String(FAR_PORT)], gateway)
    await late.talk.see("outside: right\r\n")
  },
  "a line that is cut, and nobody left who holds it": async (place) => {
    const outside = await place.outside()
    const far = new Far(true)
    const gateway = await outside.gateway(far.connect)
    const cut = await guest(place, ["until", FAR_HOST, String(FAR_PORT)], gateway)
    await cut.talk.see("open\r\n")
    far.break()
    await cut.talk.see("-1 Connection reset by peer\r\n")
    const left = await guest(place, ["until", FAR_HOST, String(FAR_PORT)], gateway)
    await left.talk.see("open\r\n")
    await outside.stop()
    await left.talk.see("-1 Connection reset by peer\r\n")
    // A program that ends is heard outside.
    const again = await place.outside()
    const later = new Far(true)
    const ends = await guest(place, ["until", FAR_HOST, String(FAR_PORT)], await again.gateway(later.connect))
    await ends.talk.see("open\r\n")
    same(later.noted, [])
    ends.close()
    await until(() => later.noted.length === 1)
    await again.stop()
  },
  "requests from the page to a server in here": async (place) => {
    const outside = await place.outside()
    const seen: number[][] = []
    const stop = watchServers(outside.kernel, (servers) => void seen.push(servers.map(({ port }) => port)))
    const ask = (method: string, target: string, body = "") => answerOf(outside, SERVER_PORT, { method, target, headers: [], body: body ? encoder.encode(body) : null })
    same(await ask("GET", "/hello").then(() => "", (error: { errno?: number }) => error.errno), 14)
    const { talk, ended } = await guest(place, ["serve", String(SERVER_PORT), "5"])
    await until(() => seen.at(-1)?.includes(SERVER_PORT) === true)
    const hello = await ask("GET", "/hello")
    same([hello.status, decoder.decode(hello.body)], [200, "hello\n"])
    const large = "0123456789".repeat(6000)
    const echoed = await ask("POST", "/echo", large)
    same([echoed.status, echoed.statusText, decoder.decode(echoed.body) === large], [201, "Made", true])
    const [long, again] = await Promise.all([ask("GET", "/long"), ask("GET", "/hello")])
    same([long.body.length, long.body.every((byte, at) => byte === ((at * 7 + (at >> 8)) & 0xff)), again.status], [LONG_BYTES, true, 200])
    same(await ask("GET", "/nothing").catch((error: Error) => error.message), "the server closed the connection without a response")
    await talk.see("served\r\n")
    await ended
    await until(() => seen.at(-1)?.includes(SERVER_PORT) === false)
    stop()
    await outside.stop()
  },
}
