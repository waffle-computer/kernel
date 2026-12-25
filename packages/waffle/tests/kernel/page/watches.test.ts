/** Whoever watches files hears of every change, whatever happens beside that, until it leaves. */
import { expect, spyOn, test } from "bun:test"
import { OpenFlag, ROOT_INO } from "../core.ts"
import { watchesFor } from "../../../kernel/core-install.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import { type WatchBatch, WatchBatchKind } from "../../../kernel/page/watch-batch.ts"
import { pageStore } from "./page-store.ts"

const SOME_LOOKS_MS = 30

function watched() {
  const store = pageStore()
  watchesFor(store.worker, store.theirs)
  const heard: string[] = []
  const onBatch = ({ kind, events }: WatchBatch): void => {
    if (kind !== WatchBatchKind.events) heard.push(kind)
    heard.push(...events.map(({ name }) => String(name)))
  }
  const create = (name: string): void => {
    const handle = store.theirs.open(ROOT_INO, `/${name}`, OpenFlag.CREAT, 0o600)
    expect(handle).toBeGreaterThanOrEqual(0)
    // An open file stays, also without its name.
    expect(store.theirs.close(handle)).toBe(0)
  }
  return { ...store, heard, onBatch, create }
}

test("events that were taken reach their watcher, also when something throws after that change of the tables", async () => {
  const { page, files, tables, heard, onBatch, create } = watched()
  // Only the way through TypeScript can throw there.
  const watches = new PageWatches(page, files, tables)
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const leave = await watches.watch("/", { onBatch })
  const takeFor = tables.takeFor.bind(tables)
  const drop = page.mutex.drop.bind(page.mutex)
  const dropping = spyOn(page.mutex, "drop")
  const take = spyOn(tables, "takeFor").mockImplementation((...given) => {
    const bytes = takeFor(...given)
    if (bytes === 0) return bytes
    take.mockRestore()
    dropping.mockImplementationOnce(() => {
      drop()
      throw new Error("the lock's own")
    })
    return bytes
  })
  create("one")
  expect(String(await thrown.promise)).toContain("the lock's own")
  create("two")
  while (!heard.includes("two")) await Bun.sleep(1)
  expect(heard).toContain("one")
  dropping.mockRestore()
  report.mockRestore()
  await leave()
  watches.stop()
})
test("a new watch goes on when the last one of the same file ends while it is being added", async () => {
  const { watches, heard, onBatch, create } = watched()
  const leaveFirst = await watches.watch("/", { onBatch: () => {} })
  const coming = watches.watch("/", { onBatch })
  await leaveFirst()
  const leave = await coming
  create("one")
  while (heard.length === 0) await Bun.sleep(1)
  expect(heard).toContain("one")
  expect(heard).not.toContain(WatchBatchKind.closed)
  await leave()
  watches.stop()
})
test("nobody goes on looking for a file that was gone again before its watch was ready", async () => {
  const { files, theirs, tables, inRust, watches, heard, onBatch, create } = watched()
  create("gone")
  const patient = files.patient.bind(files)
  spyOn(files, "patient").mockImplementationOnce(async (work) => {
    const number = await patient(work)
    expect(theirs.unlink(ROOT_INO, "/gone")).toBe(0)
    await watches.flush()
    return number
  })
  await watches.watch("/gone", { onBatch })
  expect(heard).toContain(WatchBatchKind.closed)
  const looks = inRust ? spyOn(inRust, "take") : spyOn(tables, "takeFor")
  // The first look would come at once, and the next one after 4 ms.
  await Bun.sleep(SOME_LOOKS_MS)
  expect(looks).not.toHaveBeenCalled()
  // Whoever comes then is heard all the same.
  const leave = await watches.watch("/", { onBatch })
  create("one")
  while (!heard.includes("one")) await Bun.sleep(1)
  await leave()
  watches.stop()
})
