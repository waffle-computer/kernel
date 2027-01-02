/** The page can ask for another length only while the file is as it has seen it. Somebody appends between two steps of that. */
import { AREA, ASKED } from "../../../../kernel/core/area.ts"
import { Errno, P } from "../../../../kernel/tables/layout.ts"
import { InodeField, ON_DISK } from "../../../../kernel/tables/store.ts"
import { type Findings, fileRow } from "../findings.ts"
import { type Host, PART, PIECE } from "./host.ts"
import { filled, leaveBehindEnd, NEW, OLD, PATH, Scene } from "./scene.ts"

const BOTH = 2 * PART
const ONE = filled(1, NEW)
const WORD = Int32Array.BYTES_PER_ELEMENT

const saidBeside = (page: Host): Int32Array =>
  new Int32Array(page.stage.buffer, page.areaAt + AREA.ASKED, ASKED.WORDS)
/** The page says that anew for each call. */
export function namesNothing(page: Host): void {
  saidBeside(page).fill(0)
}
/** What the page has seen of the file goes beside its next calls, as `sayOf` of the page does it. */
export function namesVersion({ h }: Scene, page: Host): void {
  const { at, store } = h.world
  const row = at.inode + fileRow(h, PATH) * InodeField.WORDS
  const said = saidBeside(page)
  said.fill(0)
  said[ASKED.INO] = store[row + InodeField.FILE]! & ~ON_DISK
  said[ASKED.VOLUME] = store[row + InodeField.VOLUME]!
  const pairs = [
    [ASKED.LENGTH, InodeField.SIZE],
    [ASKED.SINCE, InodeField.CONTENTS],
  ] as const
  for (const [to, from] of pairs) said.set(store.slice(row + from, row + from + 2), to)
  if (page.areaAt % WORD !== 0) throw new Error("the area is not where words are")
}

/** Answers whether the call was still under way after `at` steps. */
function appendsAfter(
  f: Findings,
  from: number,
  to: number,
  isNamed: boolean,
  at: number,
): boolean {
  const s = new Scene(f, { bytes: from })
  leaveBehindEnd(s, from)
  const page = s.mapped.onPage()
  const { left } = s
  const what = `from ${from} to ${to}${isNamed ? " with a version" : ""}, an append after step ${at}`
  if (isNamed) namesVersion(s, page)
  let end: number | undefined
  page.between = (steps) => {
    if (steps !== at) return
    end = s.size
    f.equal(`${what}: the append`, s.host.write(s.fd, end, ONE), 1)
  }
  const errno = page.resize(s.fd, to)
  page.between = undefined
  // Once the new length is there, the call is done for everybody else.
  const isRefused = isNamed && end === from
  f.equal(what, errno, isRefused ? -Errno.AGAIN : 0)
  const kept = Math.min(from, to)
  s.shows(`${what}: the old bytes`, 0, kept, OLD)
  if (isRefused || end === to) {
    f.equal(`${what}: length`, s.size, end! + 1)
    s.shows(`${what}: the new byte`, end!, end! + 1, NEW)
  } else {
    f.equal(`${what}: length`, s.size, to)
    if (to > from) s.shows(`${what}: behind it`, from + 1, to, 0)
    if (to > from && end !== undefined) s.shows(`${what}: the new byte`, end, end + 1, NEW)
  }
  f.equal(`${what}: the file that is kept`, s.h.world.kernel.proc(s.h.task.slot, P.Cuts), 0)
  if (isRefused) {
    f.equal(`${what}: without the byte`, s.resize(from), 0)
    f.equal(`${what}: pages that files can have`, s.left, left)
  }
  s.finish()
  return end !== undefined
}
export function appendsBetween(f: Findings): void {
  for (const isNamed of [true, false])
    for (const [from, to] of [
      [PIECE, BOTH],
      [BOTH, PIECE],
    ] as const) {
      let at = 1
      while (appendsAfter(f, from, to, isNamed, at)) at++
      f.isTrue("it took steps", at > 3)
    }
}

/** When the page has to wait it gives all back, and makes the same call again. Its own steps are no change by somebody else. */
export function beginsAgain(f: Findings): void {
  const s = new Scene(f, { bytes: PIECE })
  leaveBehindEnd(s, PIECE)
  const page = s.mapped.onPage()
  const { left } = s
  namesVersion(s, page)
  f.equal("give up", page.givenUp(s.fd, BOTH), 0)
  f.equal("pages that files can have", s.left, left)
  f.equal("length", s.size, PIECE)
  f.equal("the same call again", page.resize(s.fd, BOTH), 0)
  s.shows("behind the old end", PIECE, BOTH, 0)
  f.equal("the same call once more", page.resize(s.fd, BOTH), -Errno.AGAIN)
  s.finish()
}
