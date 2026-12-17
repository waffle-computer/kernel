import { expect, test } from "bun:test"
import { DrivenPage } from "./fixtures/driven-page.js"
import {
  PageLifecycle,
  PageSignal,
  StorageParkPolicy,
  type StorageParkParticipant,
  StorageChange,
  type PageObserver,
} from "../vfs/ownership/page-lifecycle.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"

/** An observer that records what it hears, in order. */
function observer() {
  const heard: string[] = []
  const losses: (OwnerLoss | undefined)[] = []
  const observing: PageObserver = {
    visibility: (visible) => void heard.push(visible ? "visible" : "hidden"),
    storage: (change, loss) => {
      heard.push(change)
      losses.push(loss)
    },
  }
  return { observing, heard, losses }
}

function participant(
  policy: StorageParkPolicy | undefined,
  {
    starting = false,
    parks = true,
    intact = true,
  }: { starting?: boolean; parks?: boolean; intact?: boolean } = {},
) {
  const calls: string[] = []
  const state = { starting, parks, intact }
  const filesystem: StorageParkParticipant = {
    policy,
    starting: () => state.starting,
    abandonStart: (reason) => void calls.push(`abandon: ${reason.message}`),
    park: async () => {
      calls.push("park")
      return state.parks
    },
    reattach: async () => void calls.push("reattach"),
    checkpoint: async () => void calls.push("checkpoint"),
    check: async () => {
      calls.push("check")
      return state.intact
    },
  }
  return { filesystem, calls, state }
}

test("a parking policy parks once on hidden and reattaches once on visible", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Hidden)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Stashed, PageSignal.Restored, PageSignal.Visible)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(calls).toEqual(["park", "reattach", "park", "reattach"])
})

test("never syncs on hidden, yet still tries to park for the back/forward cache", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Never)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  page.emit(PageSignal.Hidden, PageSignal.Stashed, PageSignal.Restored)
  expect(calls).toEqual(["checkpoint", "checkpoint", "park", "reattach"])
})

test("auto without a DOM never parks on hidden", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(undefined)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(calls).toEqual(["checkpoint"])
})

test("hidden while opening abandons the opening only where hidden pages park", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const parking = participant(StorageParkPolicy.Hidden, { starting: true })
  const syncing = participant(StorageParkPolicy.Never, { starting: true })
  lifecycle.watch(parking.filesystem)
  lifecycle.watch(syncing.filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(parking.calls).toEqual([expect.stringMatching(/^abandon: .*hidden/)])
  expect(syncing.calls).toEqual([])
})

test("a filesystem that leaves the lifecycle hears nothing more", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Hidden)
  const leave = lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden)
  leave()
  page.emit(PageSignal.Visible)
  expect(calls).toEqual(["park"])
})

test("observers hear visibility, and storage changes only after the filesystem made them", async () => {
  expect(new PageLifecycle(new DrivenPage(true)).visible).toBe(false)
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  expect(lifecycle.visible).toBe(true)
  const { filesystem } = participant(StorageParkPolicy.Hidden)
  lifecycle.watch(filesystem)
  const { observing, heard } = observer()
  lifecycle.observe(observing)
  page.emit(PageSignal.Hidden)
  expect(lifecycle.visible).toBe(false)
  await Bun.sleep(0)
  page.emit(PageSignal.Visible)
  await Bun.sleep(0)
  expect(heard).toEqual(["hidden", StorageChange.Parked, "visible", StorageChange.Resumed])
})

test("a cancelled park is not reported as parked", async () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem } = participant(StorageParkPolicy.Hidden, { parks: false })
  lifecycle.watch(filesystem)
  const { observing, heard } = observer()
  lifecycle.observe(observing)
  page.emit(PageSignal.Hidden)
  await Bun.sleep(0)
  expect(heard).toEqual(["hidden"])
})

test("leaving the lifecycle tells observers once that the storage ended, with its loss", async () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { observing, heard, losses } = observer()
  const stop = lifecycle.observe(observing)
  const leave = lifecycle.watch(participant(StorageParkPolicy.Hidden).filesystem)
  const loss = { reason: OwnerLossReason.Superseded, message: "another owner" }
  leave(loss)
  leave()
  expect(heard).toEqual([])
  await Bun.sleep(0)
  expect(heard).toEqual([StorageChange.Ended])
  expect(losses).toEqual([loss])
  stop()
  lifecycle.watch(participant(StorageParkPolicy.Hidden).filesystem)()
  await Bun.sleep(0)
  expect(heard).toEqual([StorageChange.Ended])
})

test("a filesystem that joins a page already hidden acts as if it had just hidden", () => {
  const page = new DrivenPage(true)
  const lifecycle = new PageLifecycle(page)
  const ready = participant(StorageParkPolicy.Hidden)
  const opening = participant(StorageParkPolicy.Hidden, { starting: true })
  const syncing = participant(StorageParkPolicy.Never)
  lifecycle.watch(ready.filesystem)
  lifecycle.watch(opening.filesystem)
  lifecycle.watch(syncing.filesystem)
  page.emit(PageSignal.Visible)
  expect(ready.calls).toEqual(["park", "reattach"])
  expect(opening.calls).toEqual([expect.stringMatching(/^abandon: .*hidden/)])
  expect(syncing.calls).toEqual(["checkpoint"])
})

test("a filesystem that left is not reported parked or resumed by a park or reattach in flight", async () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const parking = Promise.withResolvers<boolean>()
  const reattaching = Promise.withResolvers<void>()
  const filesystem: StorageParkParticipant = {
    policy: StorageParkPolicy.Hidden,
    starting: () => false,
    abandonStart: () => {},
    park: () => parking.promise,
    reattach: () => reattaching.promise,
    checkpoint: async () => {},
    check: async () => true,
  }
  const { observing, heard } = observer()
  lifecycle.observe(observing)
  const leave = lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden)
  parking.resolve(true)
  await Bun.sleep(0)
  page.emit(PageSignal.Visible)
  leave()
  reattaching.resolve()
  await Bun.sleep(0)
  expect(heard).toEqual(["hidden", StorageChange.Parked, "visible", StorageChange.Ended])

  const second = lifecycle.watch({ ...filesystem, park: () => parking.promise })
  page.emit(PageSignal.Hidden)
  second()
  await Bun.sleep(0)
  expect(heard.slice(4)).toEqual(["hidden", StorageChange.Ended])
})

test("a check answers for every filesystem, and one still opening cannot tell", async () => {
  const lifecycle = new PageLifecycle(new DrivenPage())
  expect(await lifecycle.checkStorage()).toBe(true)
  const { filesystem, state } = participant(undefined)
  lifecycle.watch(filesystem)
  expect(await lifecycle.checkStorage()).toBe(true)
  const opening = participant(undefined, { starting: true })
  const leave = lifecycle.watch(opening.filesystem)
  expect(await lifecycle.checkStorage()).toBe(false)
  expect(opening.calls).toEqual([])
  leave()
  state.intact = false
  expect(await lifecycle.checkStorage()).toBe(false)
})

test("only lost storage outdates the document, before observers hear", async () => {
  const lifecycle = new PageLifecycle(new DrivenPage())
  const { filesystem } = participant(undefined)
  lifecycle.watch(filesystem)({ reason: OwnerLossReason.Superseded, message: "replaced" })
  expect(lifecycle.outdated).toBe(false)
  lifecycle.watch(filesystem)({ reason: OwnerLossReason.StorageLost, message: "cleared" })
  expect(lifecycle.outdated).toBe(true)
})
