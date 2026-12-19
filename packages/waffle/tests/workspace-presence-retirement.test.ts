import { afterEach, expect, test } from "bun:test"
import { createRuntime, runtimeAvailability, RuntimeAvailabilityState } from "../index.js"
import { PresenceRole, PresenceWait } from "../workspaces.js"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import {
  FakeRuntime,
  follows,
  leads,
  PresenceWorld,
  starts,
  until,
  type TestPage,
} from "./fixtures/presence-pages.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const { cleanup, releases, memoryRuntime } = catalogMountHarness(afterEach)

function origin() {
  const world = new PresenceWorld()
  cleanup.push(() => world.closeAll())
  cleanup.push(() => Promise.all(world.pages.map((page) => page.presence.leave())))
  return world
}

async function waiting(page: TestPage, previous = 0) {
  await until(
    () => page.presence.state.wait !== undefined || starts(page) > previous,
    "retirement wait",
  )
  expect(starts(page)).toBe(previous)
  expect(page.presence.state).toEqual({
    role: PresenceRole.Starting,
    wait: PresenceWait.Retirement,
  })
}

test("a hidden join waits before the start callback and releases only one visible start", async () => {
  const old = memoryRuntime()
  await old.filesystem.ready()
  const page = origin().open("page", { visible: false })
  page.page.emit(PageSignal.Visible)
  await waiting(page)
  page.page.emit(PageSignal.Hidden)
  expect(page.role).toBe(PresenceRole.Joining)
  await old.dispose()
  expect(starts(page)).toBe(0)
  page.page.emit(PageSignal.Visible)
  await leads(page)
  expect(starts(page)).toBe(1)
})

test("a predecessor abandoned on pagehide cannot restart a failed successor", async () => {
  const old = memoryRuntime()
  const page = origin().open("waiting")
  const opening = new FakeRuntime(page, StorageParkPolicy.Hidden)
  cleanup.push(() => opening.dispose())
  const failure = new Error("successor failed")
  page.failStart = failure
  await waiting(page)
  // A persisted pagehide/pageshow pair with no visibilitychange leaves the same turn waiting.
  page.page.emit(PageSignal.Stashed, PageSignal.Restored)
  await opening.dispose()
  expect(page.startSignals).toHaveLength(0)
  await old.dispose()
  await until(() => page.role === PresenceRole.Ended, "failed successor to end presence")
  expect(page.presence.state.error).toBe(failure)
  expect(page.startSignals).toHaveLength(1)
})

const orders = [
  [PageSignal.Restored, PageSignal.Visible],
  [PageSignal.Visible, PageSignal.Restored],
] as const

test.each(orders)(
  "an abandoned opening restored via %s then %s waits for its predecessor",
  async (first, second) => {
    const page = origin().open("waiting", { park: StorageParkPolicy.Hidden })
    const opening = Promise.withResolvers<void>()
    releases.push(opening.resolve)
    page.beforeStorage = opening.promise
    await until(() => starts(page) === 1, "first opening")
    // The opening's owner is still present after its start rejects.
    const old = memoryRuntime()
    await old.filesystem.ready()
    page.page.emit(PageSignal.Stashed, PageSignal.Hidden, first, second)
    opening.resolve()
    await waiting(page, 1)
    page.page.emit(PageSignal.Hidden, PageSignal.Stashed)
    expect(page.role).toBe(PresenceRole.Joining)
    page.page.emit(first, second)
    await waiting(page, 1)
    const probes = page.probes
    await old.dispose()
    await leads(page)
    expect(page.probes).toBe(probes)
    expect(page.startSignals).toHaveLength(2)
  },
)

test("another page can lead during retirement, then hand back to this follower", async () => {
  const world = origin()
  const other = world.open("other")
  const opening = Promise.withResolvers<void>()
  releases.push(opening.resolve)
  other.beforeStorage = opening.promise
  await until(() => starts(other) === 1, "another page is opening")
  const old = memoryRuntime()
  const page = world.open("waiting")
  await waiting(page)
  opening.resolve()
  await leads(other)
  await follows(page, other)
  await old.dispose()
  expect(page.role).toBe(PresenceRole.Follower)
  expect(starts(page)).toBe(0)
  await other.presence.leave()
  await leads(page)
  expect(starts(page)).toBe(1)
})

test("leaving a presence wait cannot hold up disposal or revive the page on late release", async () => {
  const old = memoryRuntime()
  const world = origin()
  const page = world.open("waiting")
  await waiting(page)
  await page.presence.leave()
  expect(world.channels.openChannels(page)).toBe(0)
  await old.dispose()
  page.page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(starts(page)).toBe(0)
  expect(page.role).toBe(PresenceRole.Ended)
})

test("a release that another owner superseded cannot admit a start", async () => {
  const old = memoryRuntime()
  const current = runtimeAvailability()
  if (current.state !== RuntimeAvailabilityState.Held) throw new Error("Expected a predecessor")
  const next = current.released().then(memoryRuntime)
  const page = origin().open("waiting")
  await waiting(page)
  const probes = page.probes
  await old.dispose()
  const replacement = await next
  await replacement.filesystem.ready()
  await waiting(page)
  await replacement.dispose()
  await leads(page)
  expect(starts(page)).toBe(1)
  expect(page.probes).toBe(probes)
})

test("settled failure ends presence with its cause, and an owner's later retry cannot restart it", async () => {
  let stops = 0
  const failure = new Error("physical stop failed")
  const Kernel = kernelWorkerClass({
    onStop() {
      if (++stops === 1) throw failure
    },
  })
  const old = createRuntime({ workers: { fs: () => new Kernel() as unknown as Worker } })
  cleanup.push(() => old.dispose())
  await old.filesystem.ready()
  const page = origin().open("waiting")
  await waiting(page)
  expect(await rejection(old.dispose())).toBe(failure)
  await until(() => page.role === PresenceRole.Ended, "presence to end")
  expect(page.presence.state.error).toBe(failure)
  await page.presence.leave()
  expect(stops).toBe(1)
  await old.dispose()
  page.page.emit(PageSignal.Restored, PageSignal.Visible)
  expect(page.role).toBe(PresenceRole.Ended)
  expect(starts(page)).toBe(0)
})

test("hiding when the retirement wait clears withdraws the turn before start", async () => {
  const old = memoryRuntime()
  const page = origin().open("returning")
  await waiting(page)
  const hidden = Promise.withResolvers<void>()
  page.presence.onChange = (state) => {
    if (state.role !== PresenceRole.Starting || state.wait) return
    page.presence.onChange = undefined
    page.page.emit(PageSignal.Hidden)
    hidden.resolve()
  }
  await old.dispose()
  await hidden.promise
  expect(page.role).toBe(PresenceRole.Joining)
  expect(starts(page)).toBe(0)
  page.page.emit(PageSignal.Visible)
  await leads(page)
  expect(starts(page)).toBe(1)
})
