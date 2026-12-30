/** Stops of `mapping_pages`. The bytes of the home and of the stage are the caller's own. */
import { strict as assert } from "node:assert"
import { MemoryPart } from "../../../../kernel/core/regions.ts"
import { Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { PAGE } from "../disk-volume.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { ALREADY, type By, LIVE_PAGES, Mapped, NEW, OLD } from "./scene.ts"
import { giveBack } from "./turns.ts"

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
function save(m: Mapped, by: By, index: number): void {
  by.calls.stage.set(m.file.home.subarray(index * PAGE, (index + 1) * PAGE))
  assert.equal(pages(m, by, Pages.Save, index, 1, STAMP), 1)
  assert.ok(m.bytesAt(index).every((byte) => byte === NEW))
}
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
  "save a page that the file has": {
    prepare: (h) => new Mapped(h).changed().held(),
    between: Between.BYTES,
    during: (m) =>
      m.bytesAt(0).every((byte) => byte === NEW || byte === OLD.charCodeAt(0))
        ? []
        : ["the page has bytes that nobody wrote"],
    call: (m, by) => save(m, by, 0),
    again: (m, by) => {
      save(m, by, 0)
      giveBack(m, by)
    },
  },
  "save a page where the file has none": {
    prepare: (h) => new Mapped(h).changed().held(),
    between: Between.NOTHING,
    call: (m, by) => save(m, by, 1),
    again: (m, by) => {
      save(m, by, 1)
      giveBack(m, by)
    },
  },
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
