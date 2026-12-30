/** The watcher of `store-check.ts` looks at each store of a publication, with the lock and without it. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { MemoryObject, MemoryObjectKind, MemoryPart } from "../../../../kernel/core/regions.ts"
import { Busy, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { Change } from "../../../../kernel/shared-memory/publication.ts"
import { Head, InodeField, LOCK_NUMBER } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../workers.ts"
import { Core } from "../builds.ts"
import { partAt } from "../mapping-fixture.ts"
import {
  checkStores,
  isStore,
  readSites,
  saveReached,
  type Site,
  strayStores,
} from "../store-check.ts"
import { watch } from "../version.ts"
import { Mapped } from "./fixture.ts"

const PUBLISH = "mappings::publication::mapping_publish"
const RAISE = "I64AtomicStore"
const WITHOUT_LOCK = "without the lock"
const NOT_WRITTEN_DOWN = "something that is not written down"

const chosen = await chooseForFile(afterAll)
const whenWatched = test.skipIf(chosen !== Core.CHECKED)
const sites = chosen === Core.CHECKED ? await readSites() : []
await checkStores(chosen)
const stores = watch.stores
afterAll(async () => {
  watch.stores = undefined
  await saveReached()
})

const isOfPublish = ({ within }: Site): boolean => within.includes(PUBLISH)

interface Seen {
  readonly index: number
  readonly word: number
  readonly hasLock: boolean
}
/** A file whose Worker is watched, and what the watcher has seen of its publications. */
function watched() {
  if (!stores) throw new Error("nobody watches the stores")
  const seen: Seen[] = []
  watch.stores = (tables, by) => {
    const look = stores(tables, by)
    const words = new Int32Array(tables.tables.buffer)
    const lock = by.kernel.at.base + Head.LOCK
    return (index, address) => {
      look(index, address)
      const site = sites[index]!
      if (!isStore(site) || !isOfPublish(site)) return
      seen.push({ index, word: address >> 2, hasLock: (words[lock]! & LOCK_NUMBER) !== 0 })
    }
  }
  const file = new Mapped()
  watch.stores = stores
  seen.length = 0
  strayStores.clear()
  const raises = (): Seen[] =>
    seen.filter(
      ({ index, word }) => sites[index]!.op === RAISE && word === file.wordOf(MemoryPart.Brings),
    )
  return { file, raises }
}

whenWatched(
  "both ways to raise the number are allowed, one of them with a note under the lock",
  () => {
    const { file, raises } = watched()
    file.hold(Change.File, (held) => held.raise())
    expect(raises().map(({ hasLock }) => hasLock)).toEqual([false])
    file.hold(Change.Program, (held) => {
      held.raise()
      held.raise()
    })
    expect(raises().map(({ hasLock }) => hasLock)).toEqual([false, true, false])
    expect(Array.from(strayStores)).toEqual([])
  },
)

whenWatched("without the lock only the number of one's own full part may change", () => {
  const { file, raises } = watched()
  file.hold(Change.File, (held) => held.raise())
  const { index } = raises()[0]!
  const { kernel, words } = file.h.world
  const look = stores!(file.program.core.modules, { kernel })
  /** What the watcher says about this store. */
  const said = (word: number, at = index): string => {
    strayStores.clear()
    look(at, word * Int32Array.BYTES_PER_ELEMENT)
    return Array.from(strayStores).join("\n")
  }
  const brings = file.wordOf(MemoryPart.Brings)
  file.busy(Busy.Take)
  expect(said(brings)).toBe("")

  for (const field of [MemoryPart.Saved, MemoryPart.Busy, MemoryPart.Filled, MemoryPart.State])
    expect(said(file.wordOf(field))).toContain(WITHOUT_LOCK)
  expect(said(brings + 1)).toContain(WITHOUT_LOCK)
  expect(said(file.inodeAt + InodeField.CONTENTS)).toContain(WITHOUT_LOCK)
  // The row of the file has the same table, but no number there.
  expect(said(partAt(file.snapshot().file) + MemoryPart.Brings)).toContain(WITHOUT_LOCK)

  /** The same store while the row says something else. */
  const saidWith = (field: MemoryPart, value: number): string => {
    const at = file.wordOf(field)
    const kept = words[at]!
    words[at] = value
    const answer = said(brings)
    words[at] = kept
    return answer
  }
  expect(saidWith(MemoryPart.Busy, OTHER + 1)).toContain(WITHOUT_LOCK)
  expect(saidWith(MemoryPart.Busy, 0)).toContain(WITHOUT_LOCK)
  expect(saidWith(MemoryPart.Kind, MemoryObjectKind.File)).toContain(WITHOUT_LOCK)
  expect(saidWith(MemoryPart.State, PartState.Ready)).toContain(WITHOUT_LOCK)
  expect(saidWith(MemoryPart.State, PartState.Leaving)).toContain(WITHOUT_LOCK)

  // Another part, full too, which another Worker has.
  const own = partAt(file.part)
  const next = own + MemoryObject.WORDS * 2
  expect(words[next + MemoryPart.Kind]).toBe(0)
  words.copyWithin(next, own, own + MemoryObject.WORDS)
  words[next + MemoryPart.Busy] = OTHER + 1
  expect(said(next + MemoryPart.Brings)).toContain(WITHOUT_LOCK)
  words.fill(0, next, next + MemoryObject.WORDS)

  const otherOp = sites.findIndex((site) => isStore(site) && isOfPublish(site) && site.op !== RAISE)
  expect(otherOp).not.toBe(-1)
  expect(said(brings, otherOp)).toContain(WITHOUT_LOCK)
  const elsewhere = sites.findIndex((site) => site.op === RAISE && !isOfPublish(site))
  expect(elsewhere).not.toBe(-1)
  expect(said(brings, elsewhere)).toContain(WITHOUT_LOCK)

  // With the lock it needs a note, as each other store does.
  expect(kernel.mutex.tryTake()).toBe(true)
  expect(said(brings)).toContain(NOT_WRITTEN_DOWN)
  kernel.mutex.drop()
  expect(said(brings)).toBe("")
  file.busy(Busy.Release)
  strayStores.clear()
})
