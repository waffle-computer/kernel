/** Writes that begin behind the end of a mapped file, where the program may only read what is mapped. So the gap needs no pages. */
import { Errno } from "../../../../kernel/tables/layout.ts"
import { InodeField, PAGE } from "../../../../kernel/tables/store.ts"
import { Volume } from "../disk-volume.ts"
import { type Findings, fileRow } from "../findings.ts"
import { READ } from "../mapping-fixture.ts"
import { PART } from "./host.ts"
import { filled, leaveBehindEnd, NEW, OLD, PATH, Scene } from "./scene.ts"

const LENGTH = 100
/** The first page of the file, one for the map behind the direct pages, and one more. */
const LIMIT = 3

/** The first of its two pages takes the last room. The gap is ready for the shorter write too, and nobody prepares it for ever. */
export function hasRoomForSome(f: Findings): void {
  const s = new Scene(f, { bytes: LENGTH, parts: [], limit: LIMIT })
  s.homes.push(s.mapped.map(0, READ))
  leaveBehindEnd(s, LENGTH)
  f.equal("the write", s.host.write(s.fd, PART, filled(2 * PAGE, NEW)), PAGE)
  f.equal("length", s.size, PART + PAGE)
  s.shows("the old bytes", 0, LENGTH, OLD)
  s.shows("the gap", LENGTH, PART, 0)
  s.shows("what had room", PART, PART + PAGE, NEW)
  f.equal("no room is left", s.host.write(s.fd, PART + PAGE, filled(1, NEW)), -Errno.NOSPC)
  f.equal("shrink", s.resize(LENGTH), 0)
  s.finish()
}

/** The write clears the rest of the last page, which the disk is saving. So the file gets another one, and the first is free later. */
export function besideSave(f: Findings): void {
  const { h, disk, file, core } = new Volume()
  const s = new Scene(f, { bytes: LENGTH, parts: [], world: h.world })
  s.homes.push(s.mapped.map(0, READ))
  leaveBehindEnd(s, LENGTH)
  const [{ left }, start, bytes] = [s, 3 * PAGE, filled(2 * PAGE, NEW)]
  const { store, at } = h.world
  const firstPage = (): number =>
    store[at.inode + fileRow(h, PATH) * InodeField.WORDS + InodeField.DIRECT]!
  const saved = firstPage()
  const write = file.write.bind(file)
  let count = 0
  file.write = (...given) => {
    // Until the disk has copied these, nobody changes them.
    if (count === 0 && core.written.includes(saved)) count = s.host.writeLong(s.fd, start, bytes)
    return write(...given)
  }
  f.equal("a save", disk.commit(), 0)
  f.equal("the write in the middle of it", count, bytes.length)
  f.isTrue("the file has another first page", firstPage() !== saved)
  f.equal("the next save", disk.commit(), 0)
  f.equal("charged", left - s.left, bytes.length / PAGE)
  s.shows("the old bytes", 0, LENGTH, OLD)
  s.shows("the gap", LENGTH, start, 0)
  s.shows("the write", start, start + bytes.length, NEW)
  s.finish()
}
