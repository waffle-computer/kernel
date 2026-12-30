/** Whoever watches files hears of every change, whatever happens beside that, until it leaves. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { type WatchBatch, WatchBatchKind } from "../../../kernel/page/watch-batch.ts"
import { pageStore } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const SOME_LOOKS_MS = 30
const NOTHING = new Uint8Array()

function watched() {
  const store = pageStore()
  const heard: string[] = []
  const onBatch = ({ kind, events }: WatchBatch): void => {
    if (kind !== WatchBatchKind.events) heard.push(kind)
    heard.push(...events.map(({ name }) => String(name)))
  }
  const create = (name: string): void => {
    expect(store.beside.system.write(`/${name}`, NOTHING)).toBe(0)
  }
  return { ...store, heard, onBatch, create }
}

/** TypeScript can throw on release. Rust returns a whole batch, so interrupt the next read in the same turn. */
function failAfterBatch(
  { inRust, tables, page }: ReturnType<typeof watched>,
  error: Error,
): () => void {
  const fail = (): never => {
    throw error
  }
  if (inRust) {
    const read = inRust.take.bind(inRust)
    const take = spyOn(inRust, "take").mockImplementation((into) => {
      const bytes = read(into)
      if (bytes !== undefined && bytes > 0) take.mockImplementationOnce(fail)
      return bytes
    })
    return () => take.mockRestore()
  }
  if (!tables) throw new Error("missing watch tables")
  const takeFor = tables.takeFor.bind(tables)
  const drop = page.mutex.drop.bind(page.mutex)
  const dropping = spyOn(page.mutex, "drop")
  const take = spyOn(tables, "takeFor").mockImplementation((...given) => {
    const bytes = takeFor(...given)
    if (bytes === 0) return bytes
    take.mockRestore()
    dropping.mockImplementationOnce(() => {
      drop()
      throw error
    })
    return bytes
  })
  return () => {
    take.mockRestore()
    dropping.mockRestore()
  }
}

test("events that were taken reach their watcher, also when something throws after that change of the tables", async () => {
  const store = watched()
  const { watches, heard, onBatch, create } = store
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const leave = await watches.watch("/", { onBatch })
  const failure = new Error("after taking the batch")
  const restore = failAfterBatch(store, failure)
  try {
    create("one")
    expect(await thrown.promise).toBe(failure)
    expect(heard).toEqual(["one"])
    restore()
    create("two")
    while (!heard.includes("two")) await Bun.sleep(1)
    expect(heard).toEqual(["one", "two"])
  } finally {
    restore()
    report.mockRestore()
    await leave()
    watches.stop()
  }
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
  const { files, beside, tables, inRust, watches, heard, onBatch, create } = watched()
  create("gone")
  const patient = files.patient.bind(files)
  spyOn(files, "patient").mockImplementationOnce(async (work) => {
    const number = await patient(work)
    expect(beside.system.unlink("/gone")).toBe(0)
    await watches.flush()
    return number
  })
  await watches.watch("/gone", { onBatch })
  expect(heard).toContain(WatchBatchKind.closed)
  const looks = inRust ? spyOn(inRust, "take") : spyOn(tables!, "takeFor")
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
