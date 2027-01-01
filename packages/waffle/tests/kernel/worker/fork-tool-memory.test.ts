/**
 * The browser has no memory for the tool that makes the copies for a fork, or for the copies themselves. A program that needs an
 * instance at such a moment waits while all Workers give up what they only keep, and so does a fork.
 */
import { expect, spyOn } from "bun:test"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import { ROOM_TRIES } from "../../../kernel/worker/instances/memory-budget.ts"
import type { Copies, Forking } from "../../../kernel/worker/options.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootWith } from "../check.ts"
import { RELEASE, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sh } from "./driver.ts"

const KILLED = 137
/** What a shell ends with that can't fork. */
const CANNOT_FORK = 2
/** Once as it is, once when this Worker has given up what it keeps, and then after each wait for the others. */
const MOST_TRIES = 2 + ROOM_TRIES
const NO_MEMORY = new RangeError("WebAssembly.Memory(): could not allocate memory")
const REFUSALS = [
  ["Chromium says it", NO_MEMORY],
  ["Firefox throws it", "out of memory"],
] as const

async function makes({ bytes }: Forking): Promise<Copies> {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  const copies = companionOf(bytes(), (from) => synthesize(from).bytes)
  return { module: await WebAssembly.compile(copies), hasAll: true }
}
interface Scene {
  readonly host: SuspendHost
  /** How often the copies were to be made, and what the page was told. */
  readonly tries: () => number
  readonly said: readonly string[]
  /** How often all Workers were asked to give up what they keep, because the engine had no memory. */
  readonly asked: () => number
}
/** A Worker that keeps an instance, in which nothing has forked yet. The engine refuses for as long as it `lacks` memory. */
async function scene(
  refusal: unknown,
  lacks: (tries: number, host: SuspendHost) => boolean,
): Promise<Scene> {
  let tries = 0
  const said: string[] = []
  const host: SuspendHost = await bootWith(
    [{ id: "dash", path: "/usr/bin/dash", aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    {
      diagnostic: (text) => void said.push(text),
      companion: async (program) => {
        if (lacks(++tries, host)) throw refusal
        return makes(program)
      },
    },
  )
  // The first one runs until the second one does, so there are two instances. One is still kept while the next shell has the other.
  const waits = "while [ ! -e both ]; do :; done; echo both"
  const both = await Promise.all([waits, ": >both"].map((script) => sh(host, script)))
  expect(both.map(({ out }) => out)).toEqual(["both\n", ""])
  const before = Atomics.load(host.kernel.words, G.Exhausted)
  const asked = (): number => Atomics.load(host.kernel.words, G.Exhausted) - before
  return { host, tries: () => tries, said, asked }
}
const FORKS = "(echo child); echo after"
const WORKS = { out: "child\nafter\n", err: "", status: 0 }

testReleased.each(REFUSALS)(
  "a first fork goes on when this Worker gives up what it only keeps, as %s",
  async (_how, refusal) => {
    const { host, tries, said, asked } = await scene(refusal, (_, { slots }) => slots.held > 0)
    expect(host.slots.held).toBeGreaterThan(0)
    const left = spyOn(host.slots, "leftBehind")
    expect(await sh(host, FORKS)).toMatchObject(WORKS)
    // The next one that the engine refuses may be another Worker, so they all hear of it.
    expect([tries(), asked()]).toEqual([2, 1])
    // Each time there may be a memory that the engine has to collect.
    expect(left).toHaveBeenCalledTimes(tries())
    expect(said).toEqual([])
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased.each(REFUSALS)(
  "it waits while the other Workers give up theirs, as %s",
  async (_how, refusal) => {
    const { host, tries, said, asked } = await scene(refusal, () => asked() < ROOM_TRIES)
    expect(await sh(host, FORKS)).toMatchObject(WORKS)
    expect([tries(), asked()]).toEqual([MOST_TRIES, ROOM_TRIES])
    expect(said).toEqual([])
  },
)
testReleased.each(REFUSALS)("it fails when there is never any, as %s", async (_how, refusal) => {
  const { host, tries, said } = await scene(refusal, () => true)
  for (const time of [1, 2]) {
    const { out, err, status } = await sh(host, FORKS)
    expect({ out, status }).toEqual({ out: "", status: CANNOT_FORK })
    expect(err).toContain("Cannot fork")
    expect(tries()).toBe(time * MOST_TRIES)
    expect(said).toHaveLength(time)
  }
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased("two that wait for the same copies share the tries", async () => {
  const { host, tries } = await scene(NO_MEMORY, (count) => count < MOST_TRIES)
  const both = await Promise.all([sh(host, FORKS), sh(host, FORKS)])
  for (const one of both) expect(one).toMatchObject(WORKS)
  expect(tries()).toBe(MOST_TRIES)
})
testReleased("nobody tries again once the program that forks is killed", async () => {
  const waits = Promise.withResolvers<void>()
  const { host, tries, said } = await scene(NO_MEMORY, (count) => {
    if (count === 2) waits.resolve()
    return true
  })
  const number = Promise.withResolvers<string>()
  const ended = sh(host, `echo $$; ${FORKS}`, {
    atOnce: true,
    stdout: (bytes) => number.resolve(new TextDecoder().decode(bytes)),
  })
  const pid = (await number.promise).trim()
  await waits.promise
  await sh(host, `kill -9 ${pid}`)
  expect((await ended).status).toBe(KILLED)
  const before = tries()
  expect(before).toBeLessThan(MOST_TRIES)
  // The next one that forks starts anew, and its tries are all that there are.
  expect((await sh(host, FORKS)).status).toBe(CANNOT_FORK)
  expect(tries()).toBe(before + MOST_TRIES)
  expect(said).toHaveLength(1)
  expect(auditKernel(host.kernel)).toEqual([])
})
