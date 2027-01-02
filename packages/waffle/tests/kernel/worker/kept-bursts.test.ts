/**
 * Programs that ran at the same time find their instances again for a while, also when those are more than a Worker otherwise
 * keeps. Other programs come first, and nothing stays for longer than that.
 */
import { afterEach, expect, spyOn } from "bun:test"
import { MEMORY } from "../../../kernel/worker/instances/memory-budget.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased } from "../check.ts"
import { countPages } from "../given-memory.ts"
import { testReleased } from "../program-tests.ts"
import { type Launch, sh } from "./driver.ts"

const KEPT = 2
const STAGES = 6
const FOREVER = 600_000
const SHORT = 100
const PAGES = 480
const LOOK_MS = 2
const SHELL_ONLY = 100
/** What a shell answers when it found a program and could not start it. */
const CANNOT_RUN = 126

const opened: SuspendHost[] = []
afterEach(() => {
  for (const host of opened.splice(0)) host.stop()
})
async function boot(restMs: number, pages = PAGES, slots = KEPT): Promise<SuspendHost> {
  const kept = { slots, pages, grown: 64, ahead: 0, restMs, rested: 0 }
  const host = await bootReleased({ checked: true, kept })
  opened.push(host)
  return host
}
async function runs(host: SuspendHost, script: string, more?: Partial<Launch>): Promise<void> {
  expect(await sh(host, script, more)).toMatchObject({ status: 0, err: "" })
  expect(host.slots.counts.wrong).toEqual([])
}
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(LOOK_MS)
}
const idle = (host: SuspendHost): number => host.kernel.memoriesHeld() - host.slots.inUse.memories

let bursts = 0
/**
 * Each stage reads until the first one ends, and that waits until all of them run. `meanwhile` looks at the Worker then.
 * A `cat` grows before it first reads, and the Worker notes only when a program begins or ends how much all have. So the
 * burst may end only once a line has come through every `cat`.
 */
async function together(
  host: SuspendHost,
  stage: string,
  meanwhile: () => void = () => {},
  after = "",
): Promise<void> {
  const go = `/work/go-${bursts++}`
  const stages = Array.from({ length: STAGES }, () => stage)
  const pipeline = [`{ echo; until [ -e ${go} ]; do :; done; }`].concat(stages).join(" | ")
  const line = Promise.withResolvers<void>()
  const running = runs(host, `${pipeline}${after}`, { stdout: () => line.resolve() })
  // The shell and the first stage run as well.
  await until(() => host.slots.inUse.memories >= STAGES + 2)
  if (stage === "cat") await Promise.race([line.promise, running])
  meanwhile()
  await runs(host, `> ${go}`)
  await running
}
async function madeBy(host: SuspendHost, work: () => Promise<void>): Promise<number> {
  const before = host.slots.counts.made
  await work()
  return host.slots.counts.made - before
}

for (const [limit, pages] of [
  ["instances", PAGES],
  ["pages", 1],
] as const)
  testReleased(`programs that ran together are kept beyond the limit of ${limit}`, async () => {
    const host = await boot(FOREVER, pages)
    await together(host, "cat")
    expect(idle(host)).toBeGreaterThan(STAGES)
    expect(await madeBy(host, () => together(host, "cat"))).toBe(0)
    expect(auditKernel(host.kernel)).toEqual([])
  })
testReleased("programs that ran one after another are not", async () => {
  const host = await boot(FOREVER)
  await runs(host, "cat /dev/null; seq 1; head /dev/null; tail /dev/null; wc /dev/null")
  // The shell itself ran beside each of them.
  expect(idle(host)).toBe(KEPT)
})
testReleased("memory that was only counted for a while keeps no program", async () => {
  const host = await boot(FOREVER, 1, 12)
  const file = 1024
  countPages(host.kernel, file)
  await runs(host, ":")
  countPages(host.kernel, -file)
  const cat = await sh(host, "", { argv: ["/usr/bin/cat", "/dev/null"] })
  expect(cat.status).toBe(0)
  // Only one may stay when it is larger than the limit: what ended last, until others run.
  expect(idle(host)).toBeLessThanOrEqual(1)
})
testReleased("they make way for others that run together", async () => {
  const host = await boot(FOREVER)
  await together(host, "cat")
  const pages = host.kernel.memoryHeld()
  await together(host, "sort", () => {
    const { inUse } = host.slots
    expect(idle(host)).toBeLessThanOrEqual(KEPT)
    expect(host.kernel.memoryHeld()).toBeLessThanOrEqual(Math.max(pages, inUse.pages + PAGES))
  })
})
testReleased("a program that starts gets their room when the page has no other", async () => {
  const host = await boot(FOREVER)
  await together(host, "cat")
  const { dropped } = host.slots.counts
  // Others have nearly all that is left, and `bash` needs more.
  const others = MEMORY.pages - host.kernel.memoryHeld() - 10
  countPages(host.kernel, others)
  await runs(host, "bash -c :")
  countPages(host.kernel, -others)
  expect(host.slots.counts.dropped).toBeGreaterThan(dropped)
})
testReleased(
  "one that still finds no room hears so only once nothing is kept any more",
  async () => {
    const host = await boot(FOREVER)
    await together(host, "cat")
    const kept = idle(host)
    expect(kept).toBeGreaterThan(STAGES)
    const { dropped } = host.slots.counts
    // That is enough for the shell, and not for `bash`, whatever else is given up.
    const others = MEMORY.pages - SHELL_ONLY
    countPages(host.kernel, others)
    const refused = await sh(host, "bash -c :")
    expect(refused.err).toContain("Out of memory")
    expect(refused.status).toBe(CANNOT_RUN)
    // The shell that asked is the only one that was not in the way.
    expect(host.slots.counts.dropped - dropped).toBeGreaterThanOrEqual(kept - 1)
    countPages(host.kernel, -others)
    await runs(host, "bash -c :")
  },
)
testReleased("a Worker without work gives them back by itself", async () => {
  const host = await boot(SHORT)
  await together(host, "cat")
  await until(() => host.kernel.memoriesHeld() === 0)
  expect(host.kernel.memoryHeld()).toBe(0)
})
testReleased("so does one in which short commands follow each other", async () => {
  const host = await boot(SHORT)
  await together(host, "cat")
  while (idle(host) > KEPT) {
    await runs(host, ":")
    // Timers get their turn, and the Worker is never idle for long.
    await Bun.sleep(LOOK_MS)
  }
})
testReleased("so does one in which another program still computes", async () => {
  const host = await boot(SHORT)
  let isOver = false
  const all = together(host, "cat", undefined, "; until [ -e /work/stop ]; do :; done")
  const running = all.then(() => (isOver = true))
  // Only the shell is left.
  await until(() => host.slots.inUse.memories === 1 && host.slots.counts.made > STAGES)
  await until(() => idle(host) <= KEPT)
  expect(isOver).toBe(false)
  await runs(host, "> /work/stop")
  await running
})
testReleased("so does one whose shell became another program without a pause", async () => {
  const host = await boot(SHORT, 1, 1)
  const loop = (over: string): string => `exec dash -c 'until [ -e ${over} ]; do :; done'`
  // It is compiled from here on, and the timer has gone.
  await runs(host, loop("/work"))
  await until(() => host.kernel.memoriesHeld() === 0)
  const running = runs(host, loop("/work/over"))
  await until(() => host.counters.execs >= 4)
  await until(() => idle(host) === 0)
  expect(host.slots.inUse.memories).toBe(1)
  await runs(host, "> /work/over")
  await running
})
testReleased("a Worker that was stopped sets no timer", async () => {
  const host = await boot(SHORT)
  await runs(host, ":")
  await until(() => host.kernel.memoriesHeld() === 0)
  const later = spyOn(globalThis, "setTimeout")
  try {
    host.stop()
    await runs(host, ":")
    expect(later.mock.calls.filter(([, ms]) => ms === SHORT)).toEqual([])
  } finally {
    later.mockRestore()
  }
})
