/** Stops of `mapping_pages`. The bytes of the home and of the stage are the caller's own. */
import { strict as assert } from "node:assert"
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { PAGE } from "../disk-volume.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { ALREADY, type By, LIVE_PAGES, Mapped, OLD } from "./scene.ts"
import { giveBack } from "./turns.ts"

const LAST = LIVE_PAGES - 1
const PER_PIECE = 4
const PART_PAGES = 4 * PER_PIECE
const STAMP = 1n
const NO_STAMP = 0n
/** With no count a call says that all pages before `first` are done. */
const DONE = 0

function pages(m: Mapped, { calls, caller }: By, action: Pages, ...of: [number, number, bigint]) {
  return calls.call("mapping_pages", caller, m.part, action, ...of)
}
function load(m: Mapped, by: By): void {
  const { stage } = by.calls
  const most = Math.min(PER_PIECE, stage.length / PAGE)
  assert.ok(most > 1)
  assert.equal(pages(m, by, Pages.Load, 0, most, NO_STAMP), most)
  const text = new TextDecoder().decode(stage.subarray(0, PAGE))
  assert.equal(text, OLD)
  assert.ok(stage.subarray(PAGE, most * PAGE).every((byte) => byte === 0))
}
/** Another copy of the page, because nobody else keeps the stage. */
function save(m: Mapped, { calls, caller }: By, index: number): number {
  calls.stage.set(m.file.home.subarray(index * PAGE, (index + 1) * PAGE))
  return pages(m, { calls, caller }, Pages.Save, index, 1, STAMP)
}
const saves = (index: number, more: Pick<Check, "prepare"> & Partial<Check>): Check => ({
  saves: index,
  between: Between.NOTHING,
  call: (m, by) => {
    assert.equal(save(m, by, index), 1)
    m.isSavedAt(index)
  },
  again: (m, by) => {
    assert.equal(save(m, by, index), 1)
    m.isSavedAt(index)
    giveBack(m, by)
  },
  ...more,
})
function reserve(m: Mapped, by: By): void {
  const count = pages(m, by, Pages.Reserve, 0, PART_PAGES, NO_STAMP)
  assert.ok(count >= LIVE_PAGES, `room for ${count} pages`)
  assert.equal(by.calls.first() >> 32n, BigInt(LIVE_PAGES))
  for (let index = 0; index < LIVE_PAGES; index++) assert.notEqual(m.pageOf(index), 0)
}

export const transfers: Readonly<Record<string, Check>> = {
  "take pages of the file": {
    prepare: (h) => new Mapped(h).held(),
    between: Between.READS,
    call: load,
    again: (m, by) => {
      load(m, by)
      giveBack(m, by)
    },
  },
  "say that a piece is filled": {
    prepare: (h) => new Mapped(h).held(),
    between: Between.NOTHING,
    call: (m, by) => assert.equal(pages(m, by, Pages.Load, PER_PIECE, DONE, NO_STAMP), 0),
    again: (m, by) => {
      eitherWay(pages(m, by, Pages.Load, PER_PIECE, DONE, NO_STAMP), ALREADY.GONE)
      assert.equal(m.of(MemoryPart.Filled), 1)
      assert.equal(m.of(MemoryPart.State), PartState.Ready)
      giveBack(m, by)
    },
  },
  "say that the last piece is filled": {
    prepare: (h) => new Mapped(h).almostFull().held(),
    between: Between.NOTHING,
    call: (m, by) => assert.equal(pages(m, by, Pages.Load, PART_PAGES, DONE, NO_STAMP), 0),
    again: (m, by) => {
      eitherWay(pages(m, by, Pages.Load, PART_PAGES, DONE, NO_STAMP), ALREADY.GONE)
      assert.equal(m.of(MemoryPart.Filled), m.of(MemoryPart.Pieces))
      assert.equal(m.of(MemoryPart.State), PartState.Full)
      giveBack(m, by)
    },
  },
  // Each byte is the old one or the new one, as with a write.
  "save a page that the file has": saves(0, {
    prepare: (h) => new Mapped(h).changed().held(),
    between: Between.BYTES,
  }),
  "save the last page, which is short": saves(LAST, {
    prepare: (h) => new Mapped(h, { hasEnd: true }).changed().held(),
    between: Between.BYTES,
  }),
  "save a page where the file has none": saves(1, {
    prepare: (h) => new Mapped(h).changed().held(),
  }),
  "save a page that the disk is writing": saves(0, {
    prepare: (h) => new Mapped(h).changed().held().frozen(),
    during: (m) => m.isKept(),
    onDisk: true,
  }),
  // Nothing says that it is saved, so it can be made again when there is room.
  "save a page that has no room": saves(1, {
    prepare: (h) => new Mapped(h, { isCramped: true }).changed().held(),
    between: Between.READS,
    call: (m, by) => assert.equal(save(m, by, 1), -Errno.NOSPC),
    again: (m, by) => {
      assert.equal(save(m, by, 1), -Errno.NOSPC)
      giveBack(m, by)
    },
  }),
  "say that all is saved": {
    prepare: (h) => new Mapped(h).copied().held(),
    between: Between.NOTHING,
    call: (m, by) => assert.equal(pages(m, by, Pages.Save, PART_PAGES, DONE, STAMP), 0),
    again: (m, by) => {
      assert.equal(pages(m, by, Pages.Save, PART_PAGES, DONE, STAMP), 0)
      assert.equal(m.of(MemoryPart.Saved), Number(STAMP))
      m.isSaved()
      giveBack(m, by)
    },
  },
  "keep room for each page": {
    prepare: (h) => new Mapped(h).full().held(),
    between: Between.NOTHING,
    call: reserve,
    again: (m, by) => {
      reserve(m, by)
      giveBack(m, by)
    },
  },
}
