import { afterAll, expect, test } from "bun:test"
import { Errno, FileState, PAGE } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Outdated } from "../../../store/disk/damage.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { liveDay, LoopFile, SIZES, synced } from "../disk-day.ts"
import { SECTOR } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

/**
 * The device doesn't give one of the two root records. A start that finds every commit and every node by the other one goes on, and tells
 * of a doubt. Its first save would go over the record that nobody has read. So it is asked for once more right before that.
 */
const LOOKS = 3
const [BEFORE, LATER] = [1, 2]

/** Both throw. */
const Write = { REFUSED: "is refused", LATE: "arrives all the same" } as const
type Write = (typeof Write)[keyof typeof Write]

/** The device gives one record only from some look on. */
class Hesitating extends LoopFile {
  place = -1
  givenAt = Infinity
  looks = 0
  /** What becomes of the next writes to that place. */
  writes: Write[] = []
  override read(into: Uint8Array, options: { at: number }): number {
    const isIt = options.at === this.place * PAGE && into.length < SECTOR
    if (isIt && ++this.looks < this.givenAt)
      throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    const fate = options.at === this.place * PAGE ? this.writes.shift() : undefined
    if (fate === Write.REFUSED) throw new DOMException("the device fails", "UnknownError")
    const written = super.write(from, options)
    if (fate === Write.LATE) throw new DOMException("the device fails", "UnknownError")
    return written
  }
}

function save(store: Programs, path: string, value: number): void {
  expect(put(store, path, value)).toBe(PAGE)
  expect(store.sync()).toBe(0)
}
/** Both records lead to the same tree, or only the newest one leads to a new one. */
function volumeWith(isApart: boolean): LoopFile {
  const file = new LoopFile()
  const { store, disk } = mounted(file, SIZES)
  for (let i = 0; i < 3 * APART; i++) save(store, "/a", BEFORE)
  if (!isApart) return file
  disk.checkpointAt = 0
  while (leadsToSame(...(readRoots(file) as [Int32Array, Int32Array])))
    if (!disk.step()) save(store, "/a", BEFORE)
  return file
}
const TREES = [
  ["both lead to the same tree", false],
  ["they lead to different trees", true],
] as const
const Which = { NEWEST: 0, OLDER: 1 } as const
type Which = (typeof Which)[keyof typeof Which]

const generationsIn = (file: LoopFile): number[] =>
  readRoots(new LoopFile(file)).map((root) => root[R.GENERATION]!)
/** A start that never gets this record. After it the device gives it from look `givenAt` on. */
function startWithout(which: Which, isApart: boolean, givenAt: number) {
  const file = new Hesitating(volumeWith(isApart))
  const generations = generationsIn(file)
  file.place = generations[which]! & 1
  const mount = mounted(file, SIZES)
  expect(mount.disk.volume.doubt).toBeDefined()
  Object.assign(file, { givenAt, looks: 0 })
  return { ...mount, file, generations }
}

for (const [name, isApart] of TREES) {
  test.each([1, LOOKS])(
    `the first save doesn't go over a newer record that the device gives at look %i before it, ${name}`,
    (givenAt) => {
      const { store, file, generations } = startWithout(Which.NEWEST, isApart, givenAt)
      put(store, "/b", LATER)
      expect(() => store.sync()).toThrow(Outdated)
      expect([file.looks, generationsIn(file)]).toEqual([givenAt, generations])
      const next = mounted(file, SIZES)
      expect([next.disk.volume.doubt, next.disk.loss]).toEqual([undefined, undefined])
      expect(valueOf(next.store, "/a")).toBe(BEFORE)
      save(next.store, "/b", LATER)
      expect(valueOf(mounted(file, SIZES).store, "/b")).toBe(LATER)
    },
  )
  test(`it goes over a record that the device still doesn't give at the last look, ${name}`, () => {
    const { store, file } = startWithout(Which.NEWEST, isApart, LOOKS + 1)
    save(store, "/b", LATER)
    expect(file.looks).toBe(LOOKS)
    const next = mounted(file, SIZES)
    expect([next.disk.volume.doubt, next.disk.loss]).toEqual([undefined, undefined])
    expect([valueOf(next.store, "/a"), valueOf(next.store, "/b")]).toEqual([BEFORE, LATER])
  })
  test(`it goes over an older record, whether the device gives it or not, ${name}`, () => {
    for (const givenAt of [1, LOOKS, LOOKS + 1]) {
      const { store, file } = startWithout(Which.OLDER, isApart, givenAt)
      save(store, "/b", LATER)
      const next = mounted(file, SIZES)
      expect([valueOf(next.store, "/a"), valueOf(next.store, "/b")]).toEqual([BEFORE, LATER])
    }
  })
  test.each([[[Write.LATE]], [[Write.LATE, Write.REFUSED]], [[Write.LATE, Write.LATE]]])(
    `it goes on when its own record is there although the write threw (%p), ${name}`,
    (writes) => {
      for (const givenAt of [1, LOOKS + 1]) {
        const { store, file, generations } = startWithout(Which.OLDER, isApart, givenAt)
        file.writes = writes.slice()
        put(store, "/b", LATER)
        expect(writes.map(() => store.sync())).toEqual(writes.map(() => -Errno.IO))
        expect(file.writes).toEqual([])
        expect(generationsIn(file)[0]).toBeGreaterThan(generations[0]!)
        expect(store.sync()).toBe(0)
        const next = mounted(file, SIZES)
        expect([valueOf(next.store, "/a"), valueOf(next.store, "/b")]).toEqual([BEFORE, LATER])
      }
    },
  )
  test(`nor does it go over one that the same start got after it had gone by the other one, ${name}`, () => {
    const file = new Hesitating(volumeWith(isApart))
    const generations = generationsIn(file)
    Object.assign(file, { place: generations[Which.NEWEST]! & 1, givenAt: 2 })
    const { store, disk } = mounted(file, SIZES)
    expect(disk.volume.doubt).toBeDefined()
    put(store, "/b", LATER)
    expect(() => store.sync()).toThrow(Outdated)
    expect(generationsIn(file)).toEqual(generations)
  })
}

test("a page hears that its volume has to be opened anew, and no sync says that something is saved", async () => {
  const file = new Hesitating(volumeWith(true))
  file.place = generationsIn(file)[Which.NEWEST]! & 1
  const answers: number[] = []
  const day = liveDay(file, function* program(it) {
    Object.assign(file, { givenAt: 1 })
    put(it.store, "/b", LATER)
    answers.push(yield* synced(it))
  })
  expect(await day.catch((error) => error)).toMatchObject({ state: FileState.CHANGED })
  expect(answers).toEqual([])
  expect(valueOf(mounted(new LoopFile(file), SIZES).store, "/a")).toBe(BEFORE)
})
