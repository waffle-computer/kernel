import { expect, test } from "bun:test"
import {
  PageLifecycle,
  PageSignal,
  StorageParkPolicy,
  type PageLifecycleSource,
  type StorageParkParticipant,
} from "../vfs/ownership/page-lifecycle.js"

class FakePage implements PageLifecycleSource {
  private listener: ((signal: PageSignal) => void) | undefined
  constructor(private hiddenNow = false) {}
  listen(listener: (signal: PageSignal) => void): void {
    this.listener = listener
  }
  hidden(): boolean {
    return this.hiddenNow
  }
  emit(...signals: PageSignal[]): void {
    for (const signal of signals) {
      if (signal === PageSignal.Hidden || signal === PageSignal.Visible)
        this.hiddenNow = signal === PageSignal.Hidden
      this.listener?.(signal)
    }
  }
}

function participant(
  policy: StorageParkPolicy | undefined,
  { starting = false }: { starting?: boolean } = {},
) {
  const calls: string[] = []
  const state = { starting }
  const filesystem: StorageParkParticipant = {
    policy,
    starting: () => state.starting,
    abandonStart: (reason) => void calls.push(`abandon: ${reason.message}`),
    park: async () => void calls.push("park"),
    reattach: async () => void calls.push("reattach"),
    checkpoint: async () => void calls.push("checkpoint"),
  }
  return { filesystem, calls, state }
}

test("a parking policy parks once on hidden and reattaches once on visible", () => {
  const page = new FakePage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Hidden)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Stashed, PageSignal.Restored, PageSignal.Visible)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(calls).toEqual(["park", "reattach", "park", "reattach"])
})

test("never syncs on hidden, yet still tries to park for the back/forward cache", () => {
  const page = new FakePage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Never)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  page.emit(PageSignal.Hidden, PageSignal.Stashed, PageSignal.Restored)
  expect(calls).toEqual(["checkpoint", "checkpoint", "park", "reattach"])
})

test("auto without a DOM never parks on hidden", () => {
  const page = new FakePage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(undefined)
  lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden, PageSignal.Visible)
  expect(calls).toEqual(["checkpoint"])
})

test("hidden while opening abandons the opening only where hidden pages park", () => {
  const page = new FakePage()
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
  const page = new FakePage()
  const lifecycle = new PageLifecycle(page)
  const { filesystem, calls } = participant(StorageParkPolicy.Hidden)
  const leave = lifecycle.watch(filesystem)
  page.emit(PageSignal.Hidden)
  leave()
  page.emit(PageSignal.Visible)
  expect(calls).toEqual(["park"])
})

test("a filesystem that joins a page already hidden acts as if it had just hidden", () => {
  const page = new FakePage(true)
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
