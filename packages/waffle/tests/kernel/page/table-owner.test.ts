/** Page and disk use the same lock even when no TypeScript process or store is installed. */
import { afterAll, expect, test } from "bun:test"
import "../../../kernel/core-install.ts"
import { formatFiles } from "../../../kernel/core/new-files.ts"
import { DISK_OWNER, G, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { diskFrom } from "../../../kernel/core/disk/disk.ts"
import { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { DentryField, Durable, Head, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Making } from "../../../kernel/core/making.ts"
import { brokenTable } from "../../../kernel/page/own/broken-table.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import type { Helpers } from "../../../store/disk/helpers.ts"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../store/disk/volume.ts"
import { loseDisk } from "../../../store/disk/answers.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Files, Kernel } from "../core.ts"
import { WORKER } from "../workers.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { madeInRust } from "../core/version.ts"
import { isInRust } from "../core/files.ts"
import { transparent } from "../core/sim.ts"
import { noteBroken } from "./broken-note.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker } from "../world.ts"

await chooseForFile(afterAll)

function owners(durable = Durable.NO) {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const { memory, core } = memoryFor(at)
  formatFiles(memory, at, durable)
  const page = new TableOwner(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const disk = new TableOwner(memory, at, DISK_OWNER)
  return { page, disk, core, store: page.words.subarray(at.base) }
}

test("the page marks its wait without sleeping and retries once the disk lets go", async () => {
  const { page, disk, store } = owners()
  disk.take()
  expect(() => page.awaitLock()).toThrow(LockTaken)
  expect(page.mutex.parks).toBe(0)
  expect(store[Head.LOCK]! & LOCK_WAITERS).toBe(LOCK_WAITERS)
  expect(disk.mutex.held()).toBe(true)
  let finished = false
  const waiting = page.whenFree(() => {
    page.awaitLock()
    finished = true
    return 42
  })
  expect(finished).toBe(false)
  disk.mutex.drop()
  expect(await waiting).toBe(42)
  expect(page.mutex.holder).toBe(0)
})

test("a retired owner cannot wait or go on even if it just won the lock", () => {
  const { page, disk } = owners()
  page.take()
  page.mutex.retire(disk.mutex.owner)
  page.mutex.drop()
  expect(() => disk.heed()).toThrow(Condemned)
  expect(() => disk.awaitLock()).toThrow(Condemned)
  expect(page.mutex.holder).toBe(0)
})

test("a wait repairs an interrupted update before giving the lock back", () => {
  const { disk, store } = owners()
  disk.take()
  const { undo } = disk.at
  store[undo] = G.Demand
  store[undo + 1] = 17
  store[Head.UNDO] = 1
  disk.words[G.Demand] = 31
  let observed: number | undefined
  disk.mutex.onDropped = () => {
    observed = disk.words[G.Demand]
  }
  disk.awaitLock()
  expect(observed).toBe(17)
  expect(store[Head.UNDO]).toBe(0)
  expect(disk.words[G.WordsUndone]).toBe(1)
  expect(disk.mutex.holder).toBe(0)
})

test.skipIf(isInRust())("a worker settles files under the lock and delivers pending wakes", () => {
  const { page, store } = owners()
  const worker = new Kernel(page.memory, page.at, WORKER)
  let settled = false
  class ObservedFiles extends Files {
    override settle(): void {
      settled = this.lock.held()
      super.settle()
    }
  }
  worker.handles = new ObservedFiles(page.memory, page.at, worker.mutex.owner)
  worker.take()
  const before = worker.words[G.Demand]!
  worker.set(G.Demand, before + 7)
  worker.wakes.push(G.Demand)
  let demandAtDrop: number | undefined
  worker.mutex.onDropped = () => {
    demandAtDrop = worker.words[G.Demand]
  }
  expect(() => page.awaitLock()).toThrow(LockTaken)
  worker.awaitLock()
  expect(demandAtDrop).toBe(before)
  expect(worker.words[G.Demand]).toBe(before + 1)
  expect(worker.wakes).toHaveLength(0)
  expect(settled).toBe(true)
  expect(store[Head.UNDO]).toBe(0)
  expect(worker.mutex.holder).toBe(0)
})

test("disk loss releases its lock and keeps the first failure across repeated notices", () => {
  const { disk, store } = owners()
  disk.take()
  store[Head.FAILED] = 9
  store[Head.NAMES] = 3
  store[Head.SYNC_WANT] = 13
  loseDisk(store, disk.at, disk.mutex.owner)
  loseDisk(store, disk.at, disk.mutex.owner)
  expect(store[Head.FAILED]).toBe(9)
  expect(store[Head.SYNC_ERRNO]).toBe(Errno.IO)
  expect(store[Head.FULL]).toBe(Errno.IO)
  expect(store[Head.SYNC_DONE]).toBe(13)
  expect(store[Head.NAMES]).toBe(4)
  expect(disk.mutex.holder).toBe(0)
})

function openTerminal(durable = Durable.NO) {
  const { page, disk, core } = owners(durable)
  const rust = pageCore(page, core)!
  const host = rust.needed
  const slot = host.createHost()
  expect(slot).toBeGreaterThanOrEqual(0)
  const terminal = rust.terminals.make(24, 80, 0, false)
  const fd = rust.terminals.open(slot, terminal)
  expect(fd).toBeGreaterThanOrEqual(0)
  return { page, disk, rust, host, slot, terminal, fd }
}

test.skipIf(!isInRust())("a page wait serves keys left under its own lock", () => {
  const { page, rust, host, slot, terminal, fd } = openTerminal()
  try {
    const before = page.words[G.ScreenWake]
    page.take()
    const typed = rust.terminals.type(terminal, Uint8Array.of(65, 13))
    const pending = page.words[G.Notes]
    page.awaitLock()
    expect(typed).toBe(2)
    expect(pending).not.toBe(0)
    expect(page.mutex.holder).toBe(0)
    expect(page.words[G.Notes]).toBe(0)
    expect(page.words[G.ScreenWake]).not.toBe(before)
    const echo = new Uint8Array(3)
    expect(rust.terminals.look(terminal, echo)).toBe(3)
    expect(echo).toEqual(Uint8Array.of(65, 13, 10))
  } finally {
    rust.terminals.askEnd(terminal)
    host.close(slot, fd)
  }
})

test.skipIf(!isInRust())("the disk leaves pending keys alone after finding broken tables", () => {
  const { disk, rust, host, terminal } = openTerminal()
  const { modules } = host
  const sim = transparent(modules.tables, () => {})
  const begin = diskFrom(modules, disk, { sim: { ...sim } })
  begin()
  // The same disk serves a key while the tables are whole.
  disk.take()
  expect(rust.terminals.type(terminal, Uint8Array.of(65))).toBe(1)
  expect(disk.words[G.Notes]).not.toBe(0)
  disk.awaitLock()
  expect(disk.words[G.Notes]).toBe(0)

  disk.take()
  expect(rust.terminals.type(terminal, Uint8Array.of(13))).toBe(1)
  const pending = disk.words[G.Notes]
  expect(pending).not.toBe(0)
  const before = disk.words[G.ScreenWake]
  noteBroken(disk)
  expect(() => disk.awaitLock()).toThrow(Condemned)
  expect(disk.mutex.holder).toBe(0)
  expect(disk.words[G.Notes]).toBe(pending)
  expect(disk.words[G.ScreenWake]).toBe(before)
})

test.skipIf(!isInRust())(
  "a broken Worker unlock leaves the installed terminal callback idle",
  () => {
    const { page, rust, terminal } = openTerminal()
    const { kernel, files } = newWorker(page.memory, page.at, WORKER, [])
    expect(kernel.core).toBeDefined()
    expect(kernel.mutex.onDropped).toBeFunction()
    expect(files.lock.onDropped).toBe(kernel.mutex.onDropped)
    kernel.take()
    expect(rust.terminals.type(terminal, Uint8Array.of(65))).toBe(1)
    expect(kernel.words[G.Notes]).not.toBe(0)
    kernel.awaitLock()
    expect(kernel.words[G.Notes]).toBe(0)
    const echo = new Uint8Array(1)
    expect(rust.terminals.look(terminal, echo)).toBe(1)
    expect(echo).toEqual(Uint8Array.of(65))
    kernel.take()
    expect(rust.terminals.type(terminal, Uint8Array.of(13))).toBe(1)
    const pending = kernel.words[G.Notes]
    const wake = kernel.words[G.ScreenWake]
    expect(pending).not.toBe(0)
    noteBroken(kernel)
    expect(() => kernel.awaitLock()).toThrow(Condemned)
    expect(kernel.mutex.holder).toBe(0)
    expect([kernel.words[G.Notes], kernel.words[G.ScreenWake]]).toEqual([pending, wake])
  },
)

/** Use the disk's actual Wasm unlock, including the one in abandon after a failed save. */
function saveWithKeys(broken: boolean) {
  const { page, disk, rust, host, terminal } = openTerminal(Durable.DISK)
  const { at, memory, words } = disk
  page.broken.errorOf = brokenTable
  const checked = coreNamed(process.env.LAB_CORE) !== Core.RUST
  let armed = false
  let pending = 0
  const type = () => {
    armed = false
    expect(rust.terminals.type(terminal, Uint8Array.of(65, 13))).toBe(2)
    pending = words[G.Notes]!
    expect(pending).not.toBe(0)
  }
  const sim = transparent(host.modules.tables, () => {
    if (armed && disk.mutex.held()) type()
  })
  const { make, answered } = diskFrom(host.modules, disk, { sim: { ...sim } })!()
  let changes!: Helpers["changes"]
  const volume = openInMemory(memory, at, disk.mutex.owner, new FileInMemory(), 8192, (given) => {
    const helpers = make(given)
    changes = helpers.changes
    return helpers
  })
  volume.onAnswered = answered
  volume.lock.onDropped = disk.mutex.onDropped
  expect(madeInRust(host, { kind: Making.DIRECTORY, path: "/work" })).toBe(0)
  const store = words.subarray(at.base)
  const row = store[Head.DIRTY_DENTRIES]!
  expect(row).toBeGreaterThan(0)
  const keeper = new LockKeeper(page, WORKER)
  keeper.take()
  try {
    if (broken) store[at.dentry + row * DentryField.WORDS + DentryField.PARENT] = 0
    // The checked module can pause under the disk lock. In plain Wasm leave the note for its next holder.
    if (checked) armed = true
    else type()
  } finally {
    keeper.drop()
  }
  return { page, disk, rust, terminal, store, row, volume, changes, pending: () => pending }
}

for (const action of ["take", "commit"] as const) {
  test.skipIf(!isInRust())(`a broken disk ${action} releases the lock without taking keys`, () => {
    const { page, disk, store, row, volume, changes, pending } = saveWithKeys(true)
    const { words, mutex } = disk
    const before = words[G.ScreenWake]
    const demand = words[G.Demand]
    const committing = store[Head.COMMITTING]
    const wake = words[G.OverWake]
    const save = () => (action === "take" ? changes.take() : volume.commit())
    expect(save).toThrow(Condemned)
    expect(pending()).not.toBe(0)
    expect(mutex.holder).toBe(0)
    expect(store[Head.UNDO]).toBe(0)
    expect(store[Head.COMMITTING]).toBe(committing)
    expect(store[Head.COMMITS]).toBe(0)
    expect(words[G.Over]).toBe(Over.STOPPED)
    expect(words[G.Demand]).not.toBe(demand)
    expect(words[G.OverWake]).not.toBe(wake)
    expect(page.broken.found()?.message).toContain(`dirty entry without parent at row ${row}`)
    expect([words[G.Notes], words[G.ScreenWake]]).toEqual([pending(), before])
  })
}

test.skipIf(!isInRust())("a healthy disk commit delivers a pending key exactly once", () => {
  const { disk, rust, terminal, volume, store, pending } = saveWithKeys(false)
  const before = disk.words[G.ScreenWake]
  expect(volume.commit()).toBe(0)
  expect(store[Head.COMMITS]).toBe(1)
  expect(pending()).not.toBe(0)
  expect(disk.mutex.holder).toBe(0)
  expect(disk.words[G.Notes]).toBe(0)
  expect(disk.words[G.ScreenWake]).not.toBe(before)
  const echo = new Uint8Array(3)
  expect(rust.terminals.look(terminal, echo)).toBe(3)
  expect(echo).toEqual(Uint8Array.of(65, 13, 10))
  expect(rust.terminals.look(terminal, echo)).toBe(0)
})

test.skipIf(!isInRust())("the page opens and closes real pipes with only a table owner", () => {
  const { page, core } = owners()
  const rust = pageCore(page, core)!
  const process = rust.openProcess()
  if (typeof process === "number") throw new Error(`cannot open process ${process}`)
  try {
    expect(process.settleIn()).toBe(0)
    const pairs = process.makePipes(1, false)
    if (typeof pairs === "number") throw new Error(`cannot make pipe ${pairs}`)
    const [read, write] = pairs[0]!
    expect(process.write(write, Uint8Array.of(41))).toBe(1)
    expect(process.close(write)).toBe(0)
    expect(process.read(read, 1)).toEqual(Uint8Array.of(41))
    expect(process.read(read, 1)).toBe(0)
    expect(process.close(read)).toBe(0)
  } finally {
    process.end()
  }
  expect(page.mutex.holder).toBe(0)
})

test.skipIf(!isInRust())(
  "the page recovers an interrupted Worker before its number is reused",
  async () => {
    const { page, core, store } = owners()
    const number = 3
    const worker = new TableOwner(page.memory, page.at, number)
    pageCore(page, core)!.makeReady()
    const undertaker = new Undertaker(page)
    const lock = new LockKeeper(page, number)
    const before = page.words[G.Blocks]!
    lock.take()
    lock.cutOff(G.Blocks, 77)
    const gone = Promise.withResolvers<void>()
    const ending = undertaker.find({ number, gone: gone.promise })
    await Promise.resolve()
    expect(undertaker.hasLock(number)).toBe(true)
    expect(page.words[G.Blocks]).toBe(77)
    gone.resolve()
    const result = await ending
    expect(result.held).toBe(true)
    expect(result.undone).toBe(1)
    expect(page.words[G.Blocks]).toBe(before)
    expect(store[Head.UNDO]).toBe(0)
    expect(page.mutex.holder).toBe(0)
    expect(() => worker.heed()).toThrow(Condemned)
    const next = new TableOwner(page.memory, page.at, number)
    next.awaitLock()
    expect(next.mutex.holder).toBe(0)
  },
)
