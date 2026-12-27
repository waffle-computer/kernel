/** What programs hear of a store whose disk has failed in a flush. */
import { afterAll, expect, test } from "bun:test"
import { FileState, Head, OpenFlag, StoreErrno } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { fileState, letGo } from "../../../store/disk/disk-hold.ts"
import { type Day, LoopFile, liveDay, synced } from "../disk-day.ts"
import { FailingFile, Unflushed } from "../failing-file.ts"
import { mounted } from "../mounted.ts"
import { put } from "../one-value.ts"

await chooseForFile(afterAll)

test("a program that adds a file hears at once that it can't, and asks for no save, because a hidden page answers none", () => {
  const file = new FailingFile()
  const { store } = mounted(file, { inodes: 64, pages: 64 })
  const add = (path: string): number => store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  store.close(add("/first"))
  expect(store.sync()).toBe(0)
  store.close(add("/last"))
  file.failSoon(Unflushed.GONE)
  expect(store.sync()).toBe(-StoreErrno.IO)
  const asked = store.w[Head.SYNC_WANT]
  expect(add("/late")).toBe(-StoreErrno.IO)
  expect(store.w[Head.SYNC_WANT]).toBe(asked)
})

/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000

/** Its device fails in the next flush once `duringFailure` is there, which runs in the middle of that. */
class LastFlush extends LoopFile {
  duringFailure: (() => void) | undefined
  override flush(): void {
    if (!this.duringFailure) return super.flush()
    this.duringFailure()
    throw new DOMException("the device fails", "UnknownError")
  }
}
/** What a sync answers, or `undefined` when nobody does. */
function* answered({ w, store }: Day, ticket: number): Generator<number, number | undefined> {
  for (let ms = 0; ms < MOST_MS; ms++) {
    if (Atomics.load(w, Head.SYNC_DONE) - ticket >= 0) return store.waitSync(ticket)
    yield 1
  }
  return undefined
}
test("programs in a hidden page hear it too when they sync during the last save, and when they have changed something after it", async () => {
  const file = new LastFlush()
  const heard: (number | undefined)[] = []
  await liveDay(file, function* (day) {
    const { store, w } = day
    put(store, "/first", 1)
    expect(yield* synced(day)).toBe(0)
    put(store, "/last", 1)
    let during = 0
    file.duringFailure = () => (during = store.askSync())
    letGo(w)
    for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    expect([fileState(w), Atomics.load(w, Head.FAILED) !== 0]).toEqual([FileState.CLOSED, true])
    heard.push(yield* answered(day, during))
    expect(store.chmod("/first", 0o600)).toBe(0)
    heard.push(yield* answered(day, store.askSync()))
    expect(fileState(w)).toBe(FileState.CLOSED)
  })
  expect(heard).toEqual([-StoreErrno.IO, -StoreErrno.IO])
})
