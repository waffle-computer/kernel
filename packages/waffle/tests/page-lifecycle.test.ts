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
  { starting = false, parks = true }: { starting?: boolean; parks?: boolean } = {},
) {
  const calls: string[] = []
  const state = { starting, parks }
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
  const page = new DrivenPage(false)
  const lifecycle = new PageLifecycle(page)
  expect(lifecycle.visible).toBe(false)
  const { filesystem } = participant(StorageParkPolicy.Hidden)
  lifecycle.watch(filesystem)
  const { observing, heard } = observer()
  lifecycle.observe(observing)
  page.emit(PageSignal.Visible)
  expect(lifecycle.visible).toBe(true)
  page.emit(PageSignal.Hidden)
  await Bun.sleep(0)
  page.emit(PageSignal.Visible)
  await Bun.sleep(0)
  expect(heard).toEqual([
    "visible",
    "hidden",
    StorageChange.Parked,
    "visible",
    StorageChange.Resumed,
  ])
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

test("leaving the lifecycle tells observers once that the storage ended, with its loss", () => {
  const page = new DrivenPage()
  const lifecycle = new PageLifecycle(page)
  const { observing, heard, losses } = observer()
  const stop = lifecycle.observe(observing)
  const leave = lifecycle.watch(participant(StorageParkPolicy.Hidden).filesystem)
  const loss = { reason: OwnerLossReason.Superseded, message: "another owner" }
  leave(loss)
  leave()
  expect(heard).toEqual([StorageChange.Ended])
  expect(losses).toEqual([loss])
  stop()
  lifecycle.watch(participant(StorageParkPolicy.Hidden).filesystem)()
  expect(heard).toEqual([StorageChange.Ended])
})
