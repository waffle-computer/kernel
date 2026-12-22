// Kills Workers at random moments and checks the tables after every kill.
import { Kernel } from "../kernel/kernel.ts"
import { KERNEL_BYTES, PAGE_OWNER } from "../kernel/layout.ts"
import type { CrashSetup } from "./worker.ts"

export interface CrashPlan {
  readonly workers: number
  readonly kills: number
  readonly linger: boolean
  /** Share of kills that first mark the Worker as condemned under the lock. */
  readonly condemn: number
  readonly start: () => Worker
  /** Resolves once the Worker is really gone. */
  readonly gone: (worker: Worker, lockName: string) => Promise<void>
  readonly useLocks: boolean
  /** Stop after this long, however many kills that was. */
  readonly seconds: number
}
const RETRY_MS = 5

export async function crash(plan: CrashPlan) {
  const shared = new SharedArrayBuffer(KERNEL_BYTES)
  const progress = new SharedArrayBuffer(256)
  const done = new Int32Array(progress)
  const kernel = new Kernel(shared, PAGE_OWNER)
  const live = new Map<number, { worker: Worker; lockName: string }>()
  const run = `crash-${Math.random()}`
  let seed = 1
  const spawn = async (number: number) => {
    const worker = plan.start()
    const lockName = `${run}-${seed}`
    const setup: CrashSetup = { shared, worker: number, progress, seed: 7919 * ++seed, linger: plan.linger, lockName: plan.useLocks ? lockName : undefined }
    await new Promise((resolve, reject) => {
      worker.onmessage = resolve
      worker.onerror = (event) => reject(new Error(`worker ${number}: ${event.message}`))
      worker.postMessage(setup)
    })
    worker.onerror = (event) => failures.push(`worker ${number} threw: ${event.message}`)
    live.set(number, { worker, lockName })
  }
  const failures: string[] = []
  await Promise.all(Array.from({ length: plan.workers }, (_, i) => spawn(i + 1)))
  let inUpdate = 0
  let halfDone = 0
  let undone = 0
  let condemned = 0
  let stuckForMs = 0
  let releasedFor = 0
  const exitMs: number[] = []
  const end = performance.now() + plan.seconds * 1000
  for (let kill = 0; kill < plan.kills && failures.length === 0 && performance.now() < end; kill++) {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 6))
    const number = 1 + Math.floor(Math.random() * plan.workers)
    const { worker, lockName } = live.get(number)!
    const before = performance.now()
    const mark = Math.random() < plan.condemn
    if (mark) {
      await kernel.condemnAsync(number)
      condemned++
    }
    worker.terminate()
    if (mark) {
      // The others need no proof of death to go on.
      const seen = done.slice()
      const from = performance.now()
      while (!others(seen, done, number) && performance.now() - from < 2000) {
        if (kernel.releaseFor(number)) releasedFor++
        await new Promise((resolve) => setTimeout(resolve))
      }
      stuckForMs = Math.max(stuckForMs, performance.now() - from)
    }
    await plan.gone(worker, lockName)
    exitMs.push(performance.now() - before)
    const { heldLock, undone: words } = await kernel.recover(number)
    if (heldLock) inUpdate++
    if (words > 0) halfDone++
    undone += words
    if (mark && words > 0) failures.push(`condemned Worker ${number} left ${words} words half done`)
    for (const wrong of await kernel.auditLive()) failures.push(`kill ${kill}: ${wrong}`)
    await kernel.revive(number)
    await spawn(number)
    const seen = done.slice()
    const deadline = performance.now() + 3000
    while (!others(seen, done, 0)) {
      if (performance.now() > deadline) {
        failures.push(`kill ${kill}: nobody makes progress`)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
  for (const { worker } of live.values()) worker.terminate()
  const operations = done.reduce((sum, value) => sum + value, 0)
  exitMs.sort((a, b) => a - b)
  return {
    kills: exitMs.length,
    condemned,
    heldTheLock: inUpdate,
    leftAnUpdateHalfDone: halfDone,
    wordsUndone: undone,
    operations,
    exitProofMs: { p50: exitMs[exitMs.length >> 1], p95: exitMs[Math.floor(exitMs.length * 0.95)], worst: exitMs.at(-1) },
    longestWaitForOthersMs: stuckForMs,
    lockReleasedForCondemned: releasedFor,
    failures: failures.slice(0, 10),
  }
}

function others(seen: Int32Array, now: Int32Array, except: number): boolean {
  return seen.some((value, i) => i !== except && Atomics.load(now, i) > value)
}
