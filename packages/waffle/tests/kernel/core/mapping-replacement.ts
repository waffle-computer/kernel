/** A live part owns the file bytes even when an installation would replace the source. */
import { strict as assert } from "node:assert"
import { Making, type Order, partsOf } from "../../../kernel/core/making.ts"
import { makePart } from "../../../kernel/core/making-in-rust.ts"
import { StoreErrno } from "../core.ts"
import { SOURCE_WORDS } from "../../../kernel/tables/files.ts"
import { InodeField, ModeFlag } from "../../../kernel/tables/store.ts"
import { coreFile } from "./files.ts"
import { chooseCore } from "./version.ts"
import { runCases } from "./findings.ts"
import { Guest, PAGE, READ } from "./mapping-fixture.ts"
import { PathRows } from "./path-rows.ts"

const PATH = "/open/system-file"
const MODE = 0o755
const COPY = 2 * PAGE

function make(guest: Guest, order: Order): number {
  return makePart(guest.core, partsOf([order])[0]!).answer
}

function once(order: Order, size: number): void {
  const guest = new Guest()
  const bytes = new Uint8Array([3, 2, 1])
  assert.equal(make(guest, { kind: Making.TEXT, path: PATH, mode: MODE, bytes }), 0)
  const rows = new PathRows(guest.world)
  // The contents have arrived. The image mark stays until the file is changed.
  const { files } = guest.world
  const inode = rows.look(PATH, true).row
  const mode = files.at.inode + inode * InodeField.WORDS + InodeField.MODE
  files.w[mode] = files.w[mode]! | ModeFlag.OF_IMAGE
  const fd = guest.open(PATH)
  assert.ok(fd >= 0)
  assert.equal(guest.request({ fd, prot: READ, copy: COPY, capacity: PAGE }), 0)
  assert.equal(guest.world.five.close(fd), 0)
  assert.equal(make(guest, order), -StoreErrno.BUSY)
  const current = rows.look(PATH, true)
  assert.equal(current.size, bytes.length)
  assert.equal(current.aux, 0)
  assert.ok(rows.hasFlag(inode, ModeFlag.OF_IMAGE))
  guest.release(COPY)
  assert.equal(make(guest, order), 0)
  assert.equal(rows.look(PATH, true).size, size)
}

function replaceImage(): void {
  const source = new Int32Array(SOURCE_WORDS).fill(5)
  once({ kind: Making.LATER, path: PATH, mode: MODE, source, size: PAGE, isOfImage: true }, PAGE)
}

function replaceText(): void {
  const bytes = new Uint8Array([42])
  once({ kind: Making.TEXT, path: PATH, mode: MODE, bytes, replaces: true }, bytes.length)
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases({ replaceImage, replaceText }, () => false)
