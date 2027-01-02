/**
 * Pages behind the end of a file, and the mark in its row without which a cut doesn't look for them. Each case makes such pages in
 * another way, and a cut has to give all of them back. `reserved-faults.ts` takes the mark away from each place that sets it.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/reserved-pages.ts [CASE...]`.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import {
  DIRECT_PAGES,
  Head,
  InodeField,
  ModeFlag,
  PAGE,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { endProcess } from "../processes.ts"
import { answering, makeWorld } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { Volume } from "./disk-volume.ts"
import { coreToTest } from "./files.ts"
import { type Cases, type Findings, fileRow, runCases } from "./findings.ts"
import { byDescriptor, callerOf, stopsAfter } from "./mapping-resize/abandoned.ts"
import { Host, PART } from "./mapping-resize/host.ts"
import { filled, MANY_PAGES, OLD, PATH, reserveBehind, Scene } from "./mapping-resize/scene.ts"
import { allocate, close, open, parking, readAt, resize } from "./programs.ts"
import { thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const core = coreNamed(process.env.LAB_CORE)
const RESERVED = 40
/** Without a map, with one, and with no page at all. */
const LENGTHS = [0, 3 * PAGE, (DIRECT_PAGES + 3) * PAGE] as const

function inodeWord(h: Hand, path: string, field: InodeField): number {
  const { store, at } = h.world
  return store[at.inode + fileRow(h, path) * InodeField.WORDS + field]!
}
const hasMark = (h: Hand, path: string): boolean =>
  (inodeWord(h, path, InodeField.MODE) & ModeFlag.RESERVED) !== 0
const isMarked = ({ h, path }: Scene): boolean => hasMark(h, path)
/** A cut to each of these gives back all that is behind the end, and then nothing says that there is more. */
function cuts(s: Scene, what: string, size: number, left: number): void {
  const { f } = s
  f.isWhole(s.h)
  f.equal(`${what}: cut`, s.resize(size), 0)
  f.equal(`${what}: pages that files can have`, s.left, left)
  f.isTrue(`${what}: no mark any more`, !isMarked(s))
}
function afterAllocation(f: Findings): void {
  for (const bytes of LENGTHS) {
    const s = new Scene(f, { bytes, parts: [] })
    const { left } = s
    f.isTrue("an ordinary file has no mark", !isMarked(s))
    reserveBehind(s, RESERVED)
    f.isTrue(`${bytes} bytes: pages behind the end`, s.left <= left - RESERVED)
    f.equal(`${bytes} bytes: the length`, s.size, bytes)
    f.isTrue(`${bytes} bytes: a mark`, isMarked(s))
    cuts(s, `${bytes} bytes, the same length`, bytes, left)
    s.shows("the old bytes", 0, bytes, OLD)
    s.finish()
  }
}
/** The program never comes back from a wait between two steps of `ftruncate`, and the end of the call finds the pages by the mark. */
function afterGrowth(f: Findings): void {
  for (const bytes of LENGTHS) {
    let at = 1
    while (growthStops(f, bytes, at)) at++
    f.isTrue(`${bytes} bytes: it took steps`, at > 2)
  }
}
function growthStops(f: Findings, bytes: number, at: number): boolean {
  const s = new Scene(f, { bytes })
  const what = `${bytes} bytes, stopped after step ${at}`
  const { left } = s
  const isStopped = stopsAfter(at, s, callerOf(s), byDescriptor)
  if (isStopped) {
    f.isTrue(`${what}: a mark for what is behind the end`, s.left === left || isMarked(s))
    f.equal(`${what}: let go`, s.host.calls.let_go(s.host.caller), 0)
    f.equal(`${what}: the length`, s.size, bytes)
    cuts(s, what, bytes, left)
  }
  s.finish()
  return isStopped
}
interface Loaded {
  readonly h: Hand
  readonly fd: number
  readonly size: number
}
/**
 * The row of a file leaves memory with its name, and both come back from the disk, where its map has pages behind the end. After `cut`
 * the disk has nothing there.
 */
function fromDisk(f: Findings, cut: (loaded: Loaded) => void): void {
  const { h, disk } = new Volume()
  const size = (DIRECT_PAGES + 3) * PAGE
  const s = new Scene(f, { world: h.world, bytes: size, parts: [] })
  const saved = (): number => {
    f.equal("save", disk.commit(), 0)
    return h.head(Head.DISK_FREE)
  }
  const free = saved()
  reserveBehind(s, RESERVED)
  s.close()
  f.isTrue("the disk has pages behind the end", saved() <= free - RESERVED)
  answering.disk(h.world.kernel).namesGo(disk)
  parking.park = () => disk.serveLoads()
  try {
    const fd = open(h, PATH, Open.CREAT)
    f.isTrue("open once more", fd >= 0)
    cut({ h, fd, size })
    f.isWhole(h)
    f.equal("the disk has nothing behind the end", saved(), free)
    f.equal("close", close(h, fd), 0)
  } finally {
    parking.park = undefined
  }
}
function withMap(f: Findings): void {
  fromDisk(f, ({ h, fd, size }) => {
    f.equal("bring the map", readAt(h, fd, size - PAGE, 1), 0)
    f.isWhole(h)
    f.equal("the same length", resize(h, fd, size), 0)
  })
}
/** The mark goes, although the disk still names those pages. The map leaves them out when it comes. */
function beforeMap(f: Findings): void {
  fromDisk(f, ({ h, fd, size }) => {
    const isCold = (): boolean => inodeWord(h, PATH, InodeField.INDIRECT) < 0
    f.isTrue("a mark", hasMark(h, PATH))
    f.isTrue("the map is on the disk", isCold())
    f.equal("the same length", resize(h, fd, size), 0)
    f.isTrue("no mark any more", !hasMark(h, PATH))
    f.isTrue("the map is still on the disk", isCold())
    f.isWhole(h)
    f.equal("bring the map", readAt(h, fd, size - PAGE, 1), 0)
    f.isTrue("the map is here", !isCold())
  })
}
/** Between the first two parts another thread reserves some more, behind all that were there. */
function inParts(f: Findings): void {
  const s = new Scene(f, { world: makeWorld(false, MANY_PAGES), parts: [] })
  const { left, host } = s
  reserveBehind(s, 2 * STEP_PAGES)
  const { h } = s
  const slot = thread(h, h.task, true)
  const other = new Host(host.core, slot, s.mapped.homes)
  let steps = 0
  host.between = () => {
    if (++steps === 1) reserveBehind(s, RESERVED, PART + 2 * STEP_PAGES * PAGE, other)
    f.isTrue("a mark as long as there is more", isMarked(s))
    f.isWhole(h)
  }
  cuts(s, "a long cut", 0, left)
  endProcess(h.world.kernel, slot, THREAD_OVER)
  f.isTrue("it took more than one step", steps > 0)
  s.finish()
}
/** A change that is taken back takes back the mark with the pages. */
function atAnyStep(f: Findings): void {
  const stop: Stop = {
    prepare: (h) => void open(h, PATH, Open.CREAT),
    call: (h) => {
      const errno = allocate(h, 0, 0, RESERVED * PAGE)
      if (errno !== 0) throw new Error(`allocate: ${errno}`)
    },
    several: true,
  }
  for (const fate of [Fate.ENDS, Fate.GOES_ON])
    for (const text of tryAll("an allocation", stop, false, fate).bad) f.wrong.push(text)
}
/** The bit says something else about a directory. */
function notComputed(f: Findings): void {
  const s = new Scene(f, { parts: [] })
  reserveBehind(s, RESERVED)
  const { h } = s
  f.isTrue("a mark", isMarked(s))
  const rows = new PageFileRows(h.world.kernel)
  f.isTrue("the page reads it as a file", !rows.isComputed(fileRow(h, PATH)))
  f.equal("write", s.host.write(s.fd, 0, filled(PAGE, OLD)), PAGE)
  s.shows("what was written", 0, PAGE, OLD)
  s.finish()
}

const cases: Cases = {
  "an allocation leaves pages behind the end": afterAllocation,
  "a growth of a mapped file leaves pages behind the end": afterGrowth,
  "a file with pages behind its end comes back from the disk": withMap,
  "a file is cut before its map comes from the disk": beforeMap,
  "a cut in parts": inParts,
  "a marked file is no computed one": notComputed,
  "an allocation is stopped at any step": atAnyStep,
}
const isLeftOut = (name: string): boolean => name.includes("at any step") && core === Core.RUST
await chooseCore(process.env.LAB_CORE, coreToTest)
await runCases(cases, isLeftOut)
