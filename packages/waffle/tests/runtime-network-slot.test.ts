import { expect, test } from "bun:test"
import type { SharedFilesystem } from "../browser/shared-fs.js"
import type { RuntimeReservations } from "../memory/reservations.js"
import { createNetworkSlot } from "../runtime/network.js"

test("retiring a network that was never activated schedules no work", () => {
  let attempts = 0
  const slot = createNetworkSlot({
    // Activation is the only reader of these; a never-activated slot must not touch them.
    filesystem: {} as SharedFilesystem,
    reservations: {} as RuntimeReservations,
    isDisposed: () => true,
    assertLive: () => {},
  })
  const retirement = slot.retire(async () => {
    attempts += 1
  })
  expect(retirement).toBeUndefined()
  expect(attempts).toBe(0)
  expect(slot.current).toBeUndefined()
})

test("a network that fails to load once loads again, and disposal has nothing left to await", async () => {
  const failure = new TypeError("fetch failed")
  const loads: Promise<never>[] = []
  const slot = createNetworkSlot({
    filesystem: { socketKernelBridge: () => ({}) } as SharedFilesystem,
    reservations: {} as RuntimeReservations,
    isDisposed: () => false,
    assertLive: () => {},
    loadNetwork: () => {
      const load = Promise.reject(failure)
      loads.push(load)
      return load
    },
  })
  const first = slot.activate()
  expect(slot.activate()).toBe(first)
  await expect(first).rejects.toBe(failure)
  expect(slot.retire(async () => {})).toBeUndefined()
  await expect(slot.activate()).rejects.toBe(failure)
  expect(loads).toHaveLength(2)
})
