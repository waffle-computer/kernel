/**
 * The browser has no memory for the tool that makes the copies for a fork, or for the copies themselves. A program that needs an
 * instance at such a moment waits while all Workers give up what they only keep, and so does a fork.
 */
import { expect, spyOn } from "bun:test"
import { G } from "../../../kernel/tables/layout.ts"
import { Head, IS_RETIRED } from "../../../kernel/tables/store.ts"
import { ROOM_TRIES } from "../../../kernel/worker/instances/memory-budget.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootWith } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sh } from "./driver.ts"
import { madeCopies, NO_MEMORY } from "./made-copies.ts"

const KILLED = 137
/** What `bash` ends with that can't fork. */
const CANNOT_FORK = 254
/** Its copies are in files of their own, so nobody asks for them before it forks. Those of `dash` are there as soon as it starts. */
const BASH = "/usr/bin/bash"
const bash: typeof sh = (host, script, more) =>
  sh(host, script, { argv: [BASH, "-c", script], ...more })
/** Once as it is, once when this Worker has given up what it keeps, and then after each wait for the others. */
const MOST_TRIES = 2 + ROOM_TRIES
const REFUSALS = [
  ["Chromium says it", NO_MEMORY],
  ["Firefox throws it", "out of memory"],
] as const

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
  lacks: (tries: number, host: SuspendHost) => boolean | Promise<boolean>,
  onSaid = (): void => {},
): Promise<Scene> {
  let tries = 0
  const said: string[] = []
  const host: SuspendHost = await bootWith(
    [{ id: "bash", path: BASH, aliases: [] }],
    () => `${RELEASE}/bash.wasm`,
    undefined,
    {
      diagnostic: (text) => {
        said.push(text)
        onSaid()
      },
      companion: async (program) => {
        if (await lacks(++tries, host)) throw refusal
        return madeCopies(program)
      },
    },
  )
  // The first one runs until the second one does, so there are two instances. One is still kept while the next shell has the other.
  const waits = "while [ ! -e both ]; do :; done; echo both"
  const both = await Promise.all([waits, ": >both"].map((script) => bash(host, script)))
  expect(both.map(({ out }) => out)).toEqual(["both\n", ""])
  const before = Atomics.load(host.kernel.words, G.Exhausted)
  const asked = (): number => Atomics.load(host.kernel.words, G.Exhausted) - before
  return { host, tries: () => tries, said, asked }
}
const FORKS = "(echo child); echo after"
const WORKS = { out: "child\nafter\n", err: "", status: 0 }
/** A shell that forks after it has said its number. */
async function forking(host: SuspendHost) {
  const number = Promise.withResolvers<string>()
  const ended = bash(host, `echo $$; ${FORKS}`, {
    atOnce: true,
    stdout: (bytes) => number.resolve(new TextDecoder().decode(bytes)),
  })
  return { pid: (await number.promise).trim(), ended }
}
/** Longer than the timer with which a Worker tidies up. */
const TIDIED_MS = 10
/** Tells this Worker to stop, as the page does, until the answer is called. */
function toldToStop({ words, at, worker }: SuspendHost["kernel"]): () => void {
  const mark = at.base + Head.RETIRED + worker + 1
  Atomics.or(words, mark, IS_RETIRED)
  return () => void Atomics.and(words, mark, ~IS_RETIRED)
}

testReleased.each(REFUSALS)(
  "a first fork goes on when this Worker gives up what it only keeps, as %s",
  async (_how, refusal) => {
    const { host, tries, said, asked } = await scene(refusal, (_, { slots }) => slots.held > 0)
    expect(host.slots.held).toBeGreaterThan(0)
    const left = spyOn(host.slots, "leftBehind")
    expect(await bash(host, FORKS)).toMatchObject(WORKS)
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
    expect(await bash(host, FORKS)).toMatchObject(WORKS)
    expect([tries(), asked()]).toEqual([MOST_TRIES, ROOM_TRIES])
    expect(said).toEqual([])
  },
)
testReleased.each(REFUSALS)("it fails when there is never any, as %s", async (_how, refusal) => {
  const { host, tries, said } = await scene(refusal, () => true)
  for (const time of [1, 2]) {
    const { out, err, status } = await bash(host, FORKS)
    expect({ out, status }).toEqual({ out: "", status: CANNOT_FORK })
    expect(err).toContain("fork: ")
    expect(tries()).toBe(time * MOST_TRIES)
    expect(said).toHaveLength(time)
  }
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased("two that wait for the same copies share the tries", async () => {
  const { host, tries } = await scene(NO_MEMORY, (count) => count < MOST_TRIES)
  const both = await Promise.all([bash(host, FORKS), bash(host, FORKS)])
  for (const one of both) expect(one).toMatchObject(WORKS)
  expect(tries()).toBe(MOST_TRIES)
})
testReleased("nobody tries again once the program that forks is killed", async () => {
  const waits = Promise.withResolvers<void>()
  const { host, tries, said } = await scene(NO_MEMORY, (count) => {
    if (count === 2) waits.resolve()
    return true
  })
  const { pid, ended } = await forking(host)
  await waits.promise
  await bash(host, `kill -9 ${pid}`)
  expect((await ended).status).toBe(KILLED)
  const before = tries()
  expect(before).toBeLessThan(MOST_TRIES)
  // The next one that forks starts anew, and its tries are all that there are.
  expect((await bash(host, FORKS)).status).toBe(CANNOT_FORK)
  expect(tries()).toBe(before + MOST_TRIES)
  expect(said).toHaveLength(1)
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased(
  "a tool that comes when nobody waits for it any more takes nothing from others",
  async () => {
    const waits = Promise.withResolvers<void>()
    const lacking = Promise.withResolvers<boolean>()
    const { host, tries, asked } = await scene(NO_MEMORY, (count) => {
      if (count === 2) waits.resolve()
      return count === 1 || lacking.promise
    })
    const left = spyOn(host.slots, "leftBehind")
    const { pid, ended } = await forking(host)
    await waits.promise
    await bash(host, `kill -9 ${pid}`)
    expect((await ended).status).toBe(KILLED)
    lacking.resolve(false)
    while (left.mock.calls.length < 2) await Bun.sleep(1)
    // Whatever follows from it comes before the next turn.
    await Bun.sleep(1)
    expect([tries(), asked()]).toEqual([2, 0])
    expect(await bash(host, FORKS)).toMatchObject(WORKS)
    expect([tries(), asked()]).toEqual([3, 0])
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased.each([
  ["while it tries", true, 0],
  ["while it waits for the others", false, 1],
] as const)(
  "a Worker that is told to stop %s asks nobody any more",
  async (_when, isTrying, times) => {
    let goOn = (): void => {}
    const { host, tries, said } = await scene(
      NO_MEMORY,
      async (count, { kernel }) => {
        // A Worker without work tidies up first. From then on nothing here changes the tables before the shell goes on.
        if (count === 1) await Bun.sleep(TIDIED_MS)
        if (count === 2 && isTrying) goOn = toldToStop(kernel)
        return true
      },
      // The shell hears of it next, and that may change something again.
      () => goOn(),
    )
    // The real call also wakes who waits in this Worker, and they would end by what they find.
    const starve = spyOn(host.kernel, "starve").mockImplementation(() => {
      if (!isTrying) goOn = toldToStop(host.kernel)
    })
    expect((await bash(host, FORKS)).status).toBe(CANNOT_FORK)
    expect([tries(), starve.mock.calls.length]).toEqual([2, times])
    expect(said).toHaveLength(1)
  },
)
