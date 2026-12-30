import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { PAGE, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { APART } from "../../../../store/disk/flushes.ts"
import { Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import type { Mounted } from "./mounted.ts"
import { firstLoose, flushAhead, lastStep, replayed, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"
import { cutPower, opened, Told } from "./told.ts"
import { newRecords } from "./young-volume.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
/** After so many saves of one owner both root records have been there for long. */
const MANY = 2 * APART + 1
/** Of the tab that is looked at. The second one can use the blocks that the first one gave up. */
const SAVES = 2
/** How many flushes it makes ahead: none, some, or as many as there are to make. */
const AHEAD = [0, 2, APART] as const
/** So many bytes of a record arrive when the power goes in the middle of its write. */
const HALF = 64

interface Volume {
  readonly file: Recorder
  readonly told: Told
}
function saveOn({ store }: Mounted, { file, told }: Volume, path: string, value: number): void {
  told.put(store, path, value, 1)
  const errno = store.sync()
  if (errno !== 0) throw new Error(`${path} is not saved: ${errno}`)
  told.saved(lastStep(file))
}

/**
 * Each owner saves so many times. With trees each one also writes new ones. The contents of a file that such a tree names can be
 * missing as long as their flush can, and then nobody can read it. So all of them have been there for long.
 */
function volumeOf(owners: readonly number[], hasTrees = false): Volume {
  const volume = { file: new Recorder(), told: new Told() }
  let value = 0
  for (const saves of owners) {
    const tab = tabOn(volume.file, SIZES)
    if (hasTrees) tab.disk.checkpointAt = 0
    for (let i = 0; i < saves; i++) {
      saveOn(tab, volume, i % 2 === 0 ? "/old" : "/new", ++value)
      while (hasTrees && tab.disk.step());
    }
  }
  if (hasTrees) for (let i = 0; i <= APART; i++) volume.file.flush()
  return volume
}
const STARTS: Readonly<Record<string, () => Volume>> = {
  "one save": () => volumeOf([1]),
  "three saves": () => volumeOf([3]),
  "saves of one owner": () => volumeOf([MANY]),
  "saves of two owners": () => volumeOf([1, MANY]),
  "saves of three owners": () => volumeOf([1, MANY, 1]),
  "a new tree": () => volumeOf([1, 2], true),
  "many trees": () => volumeOf([1, MANY], true),
}

/**
 * A tab makes some of the flushes ahead that its first save needs, and then it saves. The tab before it ended after its last
 * flush, or before that one returned. Whatever a power cut takes of the last flushes, a mount shows what was saved.
 */
export function flushesAhead(): void {
  for (const [name, start] of Object.entries(STARTS))
    for (const isCut of [false, true])
      for (const ahead of AHEAD) savesAfter(start(), isCut, ahead, name)
}
function savesAfter({ file: whole, told }: Volume, isCut: boolean, ahead: number, name: string) {
  const file = isCut ? replayed(whole, whole.steps.slice(0, -1)) : whole
  const from = lastStep(file)
  const earlier = file.steps.flat().length
  const tab = tabOn(file, SIZES)
  while (tab.disk.step());
  flushAhead(tab, ahead)
  for (let i = 1; i <= SAVES; i++)
    saveOn(tab, { file, told }, i % 2 === 0 ? "/new" : "/old", 40 + i)
  cutPower(file, SIZES, told, { from })
  const when = `${name}, ${isCut ? "the last flush did not return, " : ""}${ahead} flushes ahead`
  const records = newRecords(file, earlier)
  for (let end = from; end <= lastStep(file); end++)
    for (const write of file.steps[end]!)
      if (records.has(write)) tornIn(file, told, end, write, when)
}
/** Half of this record came, and nothing of the last flushes. */
function tornIn(file: Recorder, told: Told, end: number, { at, bytes }: Write, name: string): void {
  const sure = firstLoose(end)
  const left = file.after((step) => step < sure)
  left.write(bytes.subarray(0, HALF), { at })
  left.flush()
  const when = `${name}, and half of a record came before flush ${end}`
  told.judge(opened(left, SIZES, when).store, sure, when)
}

/**
 * As long as the volume was before most of it was removed. Then the file could be much shorter, also with what is set aside in it.
 * With more than 64 MiB, the tab that removes them would flush until they are free, and leave nothing to the next one.
 */
const LARGE = { FILES: 40, PIECES: 3, PAGES: 120 } as const
function afterLargeDeletion(): Recorder {
  const file = new Recorder()
  const { store } = tabOn(file, SIZES)
  const paths = Array.from({ length: LARGE.FILES }, (_, i) => `/large${i}`)
  for (const path of paths) {
    const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    for (let i = 0; i < LARGE.PIECES; i++) {
      const piece = new Uint8Array(LARGE.PAGES * PAGE).fill(1)
      if (store.write(handle, piece, i * piece.length) !== piece.length)
        throw new Error(`incomplete write of ${path}`)
      // Memory has room for one of them.
      if (store.sync() !== 0) throw new Error(`${path} is not saved`)
    }
    if (store.close(handle) !== 0) throw new Error(`cannot close ${path}`)
  }
  for (const path of paths) if (store.unlink(path) !== 0) throw new Error(`cannot delete ${path}`)
  if (store.sync() !== 0) throw new Error("the deletion is not saved")
  return file
}
const WITHOUT_MARK: Readonly<Record<string, () => Recorder>> = {
  ...Object.fromEntries(Object.entries(STARTS).map(([name, start]) => [name, () => start().file])),
  "a large deletion": afterLargeDeletion,
}

/**
 * The mark of a tab that only reads must not get into the file, and the file must not get shorter, or the tab that comes back
 * could not go on.
 */
export function aheadWithoutMark(): void {
  for (const [name, start] of Object.entries(WITHOUT_MARK)) {
    const file = start()
    const length = file.getSize()
    const away = tabOn(file, SIZES)
    const tab = tabOn(file, SIZES)
    while (tab.disk.step());
    flushAhead(tab, MANY)
    if (tab.disk.isUnsettled) fails(FixedCheck.SOON, "flushes are made ahead without end", name)
    if (!away.disk.isStillMine())
      fails(FixedCheck.LOOKS, "a tab that only reads has changed the volume", name)
    if (file.getSize() < length)
      fails(FixedCheck.LOOKS, "a tab that only reads has made the file shorter", name)
  }
}
