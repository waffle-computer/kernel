import { afterEach, expect, test } from "bun:test"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { CompanionModuleCache, CompanionRefusedError } from "../interrupt/companion-store.js"
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import { loadWafflifyCompanion, type CompanionDriverLoader } from "../interrupt/wafflify.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { buildFirstForkGuest } from "./fixtures/first-fork-guest.js"
import { REFUSED_COMPANION } from "./fixtures/refused-companion.js"

const { bytes, receipt } = await buildFirstForkGuest(0)
const program = await compileInterruptibleOwned(bytes, InterruptProfile.Ordinary, {
  prepared: receipt,
})

let release: (() => void) | undefined
afterEach(() => {
  release?.()
  release = undefined
})

function cacheFor(loadCompanion: CompanionDriverLoader) {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const reservations = ledger.openRuntime(defaultSharedMemoryPlatform)
  const reported: Error[] = []
  const report = (error: Error) => reported.push(error)
  const cache = new CompanionModuleCache({ reservations, loadCompanion, report })
  release = () => {
    cache.dispose()
    reservations.dispose()
  }
  return { cache, reported, reservedBytes: () => ledger.snapshot().reservedBytes }
}

test("a companion the browser refuses is an error of its own, for every fork", async () => {
  let builds = 0
  const { cache, reported, reservedBytes } = cacheFor(async () => () => {
    builds++
    expect(reservedBytes()).toBeGreaterThan(before)
    return { bytes: REFUSED_COMPANION.slice(), memoryBytes: 0 }
  })
  const before = reservedBytes()
  for (const fork of [1, 2]) {
    const [first, second] = await Promise.allSettled([1, 2].map(() => cache.prepareWhole(program)))
    // Two programs that wait for one companion get one error, which the page hears once.
    expect(reported).toHaveLength(fork)
    const error = reported.at(-1)!
    expect(first).toEqual({ status: "rejected", reason: error })
    expect(second).toEqual({ status: "rejected", reason: error })
    expect(error).toBeInstanceOf(CompanionRefusedError)
    expect(error.cause).toBeInstanceOf(WebAssembly.CompileError)
    expect(error.message).toBe(
      `fork: the browser refused the companion Wafflify built: ${(error.cause as Error).message}`,
    )
    expect(builds).toBe(fork)
    expect(cache.getCached(program)).toBeUndefined()
    expect({ kept: cache.size, pending: cache.pendingSize }).toEqual({ kept: 0, pending: 0 })
    expect(reservedBytes()).toBe(before)
  }
})

test("a fork after a refused companion works once the companion is valid", async () => {
  let builds = 0
  const { cache, reported } = cacheFor(async (url, request) => {
    const synthesize = await loadWafflifyCompanion(url, request)
    return (source, maximumPages) => {
      const built = synthesize(source, maximumPages)
      return builds++ === 0 ? { ...built, bytes: REFUSED_COMPANION.slice() } : built
    }
  })
  await expect(cache.prepareWhole(program)).rejects.toBeInstanceOf(CompanionRefusedError)
  const { module } = await cache.prepareWhole(program)
  expect(cache.getCached(program)).toBe(module)
  expect(reported).toHaveLength(1)
})

test("a companion refused after its forks were cancelled is not reported", async () => {
  const started = Promise.withResolvers<void>()
  const { cache, reported } = cacheFor(async () => () => {
    started.resolve()
    return { bytes: REFUSED_COMPANION.slice(), memoryBytes: 0 }
  })
  const cancel = new AbortController()
  const pending = cache.prepareWhole(program, { signal: cancel.signal })
  await started.promise
  cancel.abort()
  await expect(pending).rejects.toThrow("cancelled")
  await Bun.sleep(0)
  expect(reported).toEqual([])
})
