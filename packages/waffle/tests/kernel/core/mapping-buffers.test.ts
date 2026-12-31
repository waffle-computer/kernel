/** Real store and Rust stages. Install idle part rows in place of admission.
 * Busy and the local copy are the host's side of these transfers. */
import "../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { EAGAIN, EBUSY, EINVAL, EIO, ENOSPC, EPERM } from "../../../core/control/errno.ts"
import { Durable, WRITE_PAGES, Head, InodeField } from "../../../kernel/tables/store.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { RustCore } from "../core.ts"
import { DISK_OWNER, P, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker, type World, WORKER } from "../world.ts"
import { Core } from "./builds.ts"
import { CREATE, PAGE, pagesOf, Volume } from "./disk-volume.ts"
import { bytesOf, close, fillText, readAt, resize, writeAt } from "./programs.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/home"
const FILE = 1
const PART = 2
const PIECES = 4
const PER_PIECE = 4
const PAGES = PER_PIECE * PIECES
const SIZE = PAGES * PAGE
const HELD = WORKER + 1
const FILE_ROW = MEMORY_OBJECT_BASE
const PART_ROW = FILE_ROW + MemoryObject.WORDS

enum State {
  None,
  Asked,
  Ready,
  Full,
  Leaving,
  Refused,
}
enum BufferAction {
  Share = 1,
  Ready,
  Refuse,
  Drop,
  Free,
}
enum Pages {
  Load = 1,
  Save,
  Reserve,
}
enum Slot {
  File,
  From,
  Pieces,
  Filled,
  Brings,
  Saved,
  First,
  Second,
  Third,
  Inode,
  Stored,
}
interface Transfers {
  mapping_part(caller: number, part: number): number
  mapping_buffer(caller: number, part: number, action: BufferAction, owner: number): number
  mapping_pages(
    caller: number,
    part: number,
    action: Pages,
    first: number,
    count: number,
    stamp: bigint,
  ): number
  lose_disk(caller: number): number
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought_alone(caller: number, ticket: bigint): number
}

function hasTransfers(api: WebAssembly.Exports): api is WebAssembly.Exports & Transfers {
  return (
    typeof api.mapping_part === "function" &&
    typeof api.mapping_buffer === "function" &&
    typeof api.mapping_pages === "function" &&
    typeof api.lose_disk === "function" &&
    typeof api.ask_disk_alone === "function" &&
    typeof api.is_brought_alone === "function"
  )
}

function worker({ kernel: { core }, seat }: World) {
  if (!(core instanceof RustCore) || !hasTransfers(core.kernel))
    throw new Error("missing Rust transfers")
  const caller = core.caller(seat.proc.slot)
  const { kernel, stage } = core
  const slots = new BigUint64Array(stage.buffer, stage.byteOffset, Slot.Stored + 1)
  return { caller, kernel, stage, slots }
}

function fixture(h = new Hand(false), pieces = PIECES, from = 0) {
  const fd = h.open(PATH, CREATE)
  expect(fd).toBeGreaterThanOrEqual(0)
  const { words, kernel, tasks, at } = h.world
  const inode = h.world.rowOf(PATH)
  const row = words.subarray(PART_ROW, PART_ROW + MemoryPart.WORDS)
  words[FILE_ROW + MemoryObject.Kind] = MemoryObjectKind.File
  words[FILE_ROW + MemoryObject.File] = inode
  words[FILE_ROW + MemoryObject.Parts] = PART
  row[MemoryPart.Kind] = MemoryObjectKind.Part
  row[MemoryPart.OfFile] = FILE
  row[MemoryPart.State] = State.Asked
  row[MemoryPart.From] = from
  row[MemoryPart.Pieces] = pieces
  const page = worker(newWorker(kernel.memory, at, PAGE_OWNER, tasks))
  const program = worker(h.world)
  const { caller, kernel: api } = program
  const part = () => api.mapping_part(caller, PART)
  const buffer = (action: BufferAction, owner = 0) =>
    page.kernel.mapping_buffer(page.caller, PART, action, owner)
  const pages = (action: Pages, first: number, count: number, stamp = 0n) =>
    api.mapping_pages(caller, PART, action, first, count, stamp)
  function ready(): void {
    expect(buffer(BufferAction.Share, WORKER)).toBe(1)
    expect(buffer(BufferAction.Ready)).toBe(0)
    row[MemoryPart.Busy] = HELD
  }
  function full(): void {
    ready()
    row[MemoryPart.State] = State.Full
    row[MemoryPart.Filled] = pieces
  }
  return { h, fd, inode, row, page, ...program, part, buffer, pages, ready, full }
}

inRust("a send pins the row through delivery, later starts and the last drop", () => {
  const { buffer, kernel, caller, row, slots, inode, part, ready } = fixture()
  expect(part()).toBe(State.Asked)
  expect(kernel.mapping_part(caller, 0)).toBe(-EINVAL)
  expect(kernel.mapping_part(caller, MAX_MEMORY_OBJECTS + PART)).toBe(-EINVAL)
  expect(kernel.mapping_part(caller, FILE)).toBe(State.None)
  expect(kernel.mapping_buffer(caller, PART, BufferAction.Ready, 0)).toBe(-EPERM)
  expect(buffer(BufferAction.Share, PAGE_OWNER)).toBe(-EINVAL)
  expect(buffer(BufferAction.Share, DISK_OWNER)).toBe(0)
  expect(buffer(BufferAction.Share, 31)).toBe(1)
  expect(buffer(BufferAction.Share, 31)).toBe(0)
  expect(buffer(BufferAction.Refuse)).toBe(-EBUSY)
  expect(buffer(BufferAction.Drop, 31)).toBe(0)
  ready()
  expect(buffer(BufferAction.Share, 63)).toBe(1)
  expect(part()).toBe(State.Ready)
  expect(Array.from(slots)).toEqual([1n, 0n, 4n, 0n, 0n, 0n, 2n, 1n << 31n, 0n, BigInt(inode), 0n])
  expect(kernel.mapping_buffer(caller, PART, BufferAction.Drop, WORKER)).toBe(-EPERM)
  row[MemoryPart.State] = State.Leaving
  expect(part()).toBe(State.Leaving)
  expect(slots[Slot.Inode]).toBe(0n)
  expect(slots[Slot.File]).toBe(0n)
  expect(buffer(BufferAction.Share, 32)).toBe(-EAGAIN)
  expect(buffer(BufferAction.Free)).toBe(-EBUSY)
  expect(buffer(BufferAction.Drop, 63)).toBe(0)
  row[MemoryPart.Busy] = 0
  expect(buffer(BufferAction.Free)).toBe(-EBUSY)
  expect(kernel.mapping_buffer(caller, PART, BufferAction.Drop, WORKER)).toBe(0)
  row[MemoryPart.Busy] = HELD
  expect(buffer(BufferAction.Free)).toBe(-EBUSY)
  row[MemoryPart.Busy] = 0
  row[MemoryPart.Maps] = 1
  expect(buffer(BufferAction.Free)).toBe(-EBUSY)
  row[MemoryPart.Maps] = 0
  expect(buffer(BufferAction.Free)).toBe(0)
  expect(part()).toBe(State.None)
  expect(row[MemoryPart.Kind]).toBe(MemoryObjectKind.Free)
})

inRust("refusal wakes the waiting programs and detaches just this part once", () => {
  const { h, row, buffer, part, slots } = fixture()
  const { words, kernel } = h.world
  const before = kernel.proc(h.task.slot, P.Wake)
  const next = PART + 1
  row[MemoryPart.NextOfFile] = next
  expect(buffer(BufferAction.Refuse)).toBe(0)
  expect(part()).toBe(State.Refused)
  expect(slots[Slot.File]).toBe(BigInt(FILE))
  expect(words[FILE_ROW + MemoryObject.Parts]).toBe(next)
  expect(kernel.proc(h.task.slot, P.Wake)).not.toBe(before)
  expect(buffer(BufferAction.Refuse)).toBe(-EAGAIN)
  expect(buffer(BufferAction.Ready)).toBe(-EAGAIN)
  expect(buffer(BufferAction.Free)).toBe(-EAGAIN)
})

inRust(
  "only a live durable first volume sends to disk, and loss clears only the disk owner",
  () => {
    const { h, buffer, page, row, part, slots } = fixture(new Hand(true))
    const { words, store } = h.world
    store[Head.DURABLE] = Durable.WORKER
    expect(buffer(BufferAction.Share, DISK_OWNER)).toBe(0)
    store[Head.DURABLE] = Durable.DISK
    expect(buffer(BufferAction.Share, DISK_OWNER)).toBe(1)
    expect(buffer(BufferAction.Share, WORKER)).toBe(1)
    expect(buffer(BufferAction.Ready)).toBe(0)
    expect(part()).toBe(State.Ready)
    expect(slots[Slot.Third]).toBe(2n)
    expect(slots[Slot.Stored]).toBe(1n)
    row[MemoryPart.Busy] = DISK_OWNER + 1
    const other = PART_ROW + MemoryPart.WORDS
    words[other + MemoryPart.Kind] = MemoryObjectKind.Part
    words[other + MemoryPart.Busy] = HELD
    store[Head.DISK_GONE] = 1
    expect(page.kernel.lose_disk(page.caller)).toBe(0)
    expect(row[MemoryPart.Busy]).toBe(0)
    expect(words[other + MemoryPart.Busy]).toBe(HELD)
    expect(buffer(BufferAction.Share, DISK_OWNER)).toBe(0)
    expect(part()).toBe(State.Ready)
    expect(slots[Slot.Stored]).toBe(0n)
    expect(slots[Slot.Third]).toBe(0n)
    expect(slots[Slot.First]).toBe(2n)
  },
)

inRust(
  "a partially delivered piece stays unreadable and its retry loads holes and EOF as zeros",
  () => {
    const { h, fd, row, stage, ready, part, pages, slots } = fixture(
      new Hand(false),
      PIECES,
      PIECES,
    )
    const text = "load"
    expect(writeAt(h, fd, SIZE + PAGE, fillText(h, text))).toBe(0)
    expect(close(h, fd)).toBe(0)
    ready()
    row[MemoryPart.Busy] = 0
    expect(pages(Pages.Load, 0, 2)).toBe(-EAGAIN)
    row[MemoryPart.Busy] = HELD
    expect(pages(Pages.Save, 0, 1)).toBe(-EAGAIN)
    expect(pages(Pages.Load, 0, 3)).toBe(-EINVAL)
    expect(pages(Pages.Load, 0, 2)).toBe(2)
    expect(pages(Pages.Load, 2, 0)).toBe(-EAGAIN)
    // Simulate a lost delivery before retry. Holding Busy alone is insufficient.
    row[MemoryPart.Known] = 0
    expect(pages(Pages.Load, 2, 2)).toBe(-EAGAIN)
    row[MemoryPart.Known] = 1 << WORKER
    const home = new Uint8Array(SIZE).fill(0xcc)
    for (let first = 0; first < PAGES; first += 2) {
      stage.fill(0xaa)
      expect(pages(Pages.Load, first, 2)).toBe(2)
      home.set(stage.subarray(0, 2 * PAGE), first * PAGE)
      expect(part()).toBe(State.Ready)
      expect(slots[Slot.Filled]).toBe(BigInt(Math.floor(first / PER_PIECE)))
      if ((first + 2) % PER_PIECE === 0) expect(pages(Pages.Load, first + 2, 0)).toBe(0)
    }
    const expected = new Uint8Array(SIZE)
    expected.set(new TextEncoder().encode(text), PAGE)
    expect(home).toEqual(expected)
    expect(part()).toBe(State.Full)
    expect(slots[Slot.Filled]).toBe(BigInt(PIECES))
    expect(pages(Pages.Load, 0, 1)).toBe(-EAGAIN)
  },
)

inRust(
  "a cold second page preserves the first and can return through the disk request path",
  () => {
    const volume = new Volume()
    const { h, fd, row, caller, kernel, pages, ready, stage } = fixture(volume.h)
    const { disk, core, at } = volume
    const text = "on disk"
    expect(writeAt(h, fd, PAGE, fillText(h, text))).toBe(0)
    expect(disk.commit()).toBe(0)
    for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
    ready()
    expect(pages(Pages.Load, 0, 2)).toBe(1)
    expect(pages(Pages.Load, 1, 1)).toBe(Answer.NEEDS)
    expect(row[MemoryPart.Filled]).toBe(0)
    expect(h.world.lockHolder).toBe(0)
    row[MemoryPart.Busy] = 0
    const ticket = kernel.ask_disk_alone(caller, 0)
    expect(ticket).toBe(0n)
    disk.serveLoads()
    expect(kernel.is_brought_alone(caller, ticket)).toBe(1)
    expect(pages(Pages.Load, 1, 1)).toBe(-EAGAIN)
    row[MemoryPart.Busy] = HELD
    expect(pages(Pages.Load, 1, 1)).toBe(1)
    expect(new TextDecoder().decode(stage.subarray(0, text.length))).toBe(text)
    row[MemoryPart.Busy] = 0
    for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
    h.world.store[Head.DISK_GONE] = 1
    row[MemoryPart.Busy] = HELD
    expect(pages(Pages.Load, 1, 1)).toBe(-EIO)
  },
)

inRust("save clips a page to live EOF and publishes only the initial, unsigned Brings", () => {
  const { h, fd, row, full, part, pages, slots, stage } = fixture()
  const tail = 13
  expect(resize(h, fd, PAGE + tail)).toBe(0)
  full()
  const sequence = new BigUint64Array(
    row.buffer,
    row.byteOffset + MemoryPart.Brings * Int32Array.BYTES_PER_ELEMENT,
    1,
  )
  const start = (1n << 63n) + 42n
  Atomics.store(sequence, 0, start)
  stage.fill(0x23)
  expect(pages(Pages.Save, 0, 1, start)).toBe(1)
  expect(pages(Pages.Save, 1, 0, start)).toBe(-EINVAL)
  expect(part()).toBe(State.Full)
  expect(slots[Slot.Saved]).toBe(0n)
  Atomics.add(sequence, 0, 1n)
  stage.fill(0x41)
  expect(pages(Pages.Save, 1, 1, start)).toBe(1)
  const before = h.head(Head.PAGES_LEFT)
  for (let first = 2; first < PAGES; first++) expect(pages(Pages.Save, first, 1, start)).toBe(1)
  expect(h.head(Head.PAGES_LEFT)).toBe(before)
  expect(pages(Pages.Save, PAGES, 0, start + 2n)).toBe(-EINVAL)
  expect(pages(Pages.Save, PAGES, 0, start)).toBe(0)
  expect(pages(Pages.Save, PAGES, 0, start - 1n)).toBe(0)
  expect(part()).toBe(State.Full)
  expect(slots[Slot.Brings]).toBe(start + 1n)
  expect(slots[Slot.Saved]).toBe(start)
  row[MemoryPart.Busy] = 0
  expect(readAt(h, fd, PAGE - 1, PAGE)).toBe(0)
  expect(Array.from(bytesOf(h))).toEqual([0x23].concat(Array<number>(tail).fill(0x41)))
  expect(h.look(PATH).size).toBe(PAGE + tail)
})

inRust("the disk commits a mapped overwrite through the same dirty page list as write", () => {
  const volume = new Volume()
  const { h, fd, row, full, stage, pages } = fixture(volume.h)
  expect(writeAt(h, fd, 0, fillText(h, "old"))).toBe(0)
  expect(volume.disk.commit()).toBe(0)
  full()
  row[MemoryPart.Brings] = 1
  stage.set(new TextEncoder().encode("new"))
  expect(pages(Pages.Save, 0, 1, 1n)).toBe(1)
  row[MemoryPart.Busy] = 0
  expect(h.head(Head.DIRTY_PAGE_COUNT)).toBe(1)
  expect(volume.disk.commit()).toBe(0)
  expect(volume.core.written).toEqual(pagesOf(volume, PATH))
  expect(volume.core.written.length).toBe(1)
  for (let i = 0; i < 3; i++) volume.core.letPagesGo(0, volume.at.pages, volume.at.pages)
  expect(pagesOf(volume, PATH)).toEqual([])
  expect(volume.disk.load(h.look(PATH).ino, 0, 1)).toBe(0)
  expect(readAt(h, fd, 0, 3)).toBe(0)
  expect(new TextDecoder().decode(bytesOf(h))).toBe("new")
})

inRust(
  "reserve detects a truncate and regrowth between bounded batches, preserving data and EOF",
  () => {
    const total = WRITE_PAGES + PAGES
    const { h, fd, row, full, pages, slots } = fixture(new Hand(false), total / PER_PIECE)
    const size = (total - 2) * PAGE
    expect(writeAt(h, fd, 0, fillText(h, "kept"))).toBe(0)
    expect(resize(h, fd, size)).toBe(0)
    const before = h.head(Head.PAGES_LEFT)
    full()
    const done = pages(Pages.Reserve, 0, total)
    expect(done).toBeGreaterThan(1)
    expect(done).toBeLessThanOrEqual(WRITE_PAGES)
    const original = slots[0]!
    row[MemoryPart.Busy] = 0
    expect(resize(h, fd, PAGE)).toBe(0)
    expect(resize(h, fd, size)).toBe(0)
    row[MemoryPart.Busy] = HELD
    expect(pages(Pages.Reserve, done, total - done, original)).toBe(-EAGAIN)
    let stamp = 0n
    for (let first = 0; first < total;) {
      const count = pages(Pages.Reserve, first, total - first, stamp)
      expect(count).toBeGreaterThan(0)
      expect(count).toBeLessThanOrEqual(Math.min(total - first, WRITE_PAGES))
      stamp = slots[0]!
      first += count
    }
    row[MemoryPart.Busy] = 0
    expect(stamp).not.toBe(original)
    // One existing page, one new indirect map.
    expect(before - h.head(Head.PAGES_LEFT)).toBe(total - 2)
    expect(h.look(PATH).size).toBe(size)
    expect(readAt(h, fd, 0, 5)).toBe(0)
    expect(new TextDecoder().decode(bytesOf(h))).toBe("kept\0")
  },
)

inRust("a memory volume never posts to disk and rolls back a batch that cannot fit", () => {
  const memory = new Hand(true)
  memory.world.root.mount("/open", 2, 0o777)
  const { h, fd, row, full, pages, buffer, inode } = fixture(memory)
  expect(buffer(BufferAction.Share, DISK_OWNER)).toBe(0)
  expect(resize(h, fd, SIZE)).toBe(0)
  const before = h.head(Head.PAGES_LEFT)
  full()
  expect(pages(Pages.Reserve, 0, PAGES)).toBe(-ENOSPC)
  expect(h.head(Head.PAGES_LEFT)).toBe(before)
  const where = h.world.at.inode + inode * InodeField.WORDS
  expect(h.world.store[where + InodeField.DIRECT]).toBe(0)
  expect(h.world.lockHolder).toBe(0)
  row[MemoryPart.Busy] = 0
  expect(h.look(PATH).size).toBe(SIZE)
})
