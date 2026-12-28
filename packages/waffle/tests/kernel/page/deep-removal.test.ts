/** Trees that are deeper than the page keeps directories open. The way back up is another one when a program changes it meanwhile. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { type Doomed, Emptying, TO_EMPTY } from "../../../kernel/page/own/files/emptying.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { ROOT_INO, StoreErrno } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { aroundSteps } from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const LIMIT_MS = 60_000
const PAGES = 16_384
/** More than the page may have files open with the core in Rust. */
const DEEPER = 1_500
const DEEP_PATH = Array.from({ length: DEEPER }, () => "d").join("/")
/** After so many steps of the first removal comes a second one: at once, on the way down, near the bottom and on the way up. */
const LATER = [0, 1000, 8_900, 12_000] as const
/** The 32 lowest directories, one more for a moment, and the folder itself. */
const MOST_OPEN = 34

const TREE = "/tmp/tree"
const [OTHER, OUT] = ["/tmp/other", "/tmp/out"] as const
const LEVELS = 40
const MANY_LEVELS = 400
const MOST_TIMES = 30
/** So many levels a tree may have, and so many a test makes at once. No path can be as long as all of them. */
const [MOST_LEVELS, PIECE] = [16_384, 128] as const
/** What a test gives as the most losses, so that it is over soon. */
const FEW_LOSSES = 10
/** How many branches a tree has, and how many levels each of them has. */
const BRANCHES = [
  [8, 120],
  [12, 60],
] as const
/** Longer than the page may do nothing else. */
const LONG_MS = 10
/** The directory so many levels below the top. */
const at = (level: number): string =>
  [TREE].concat(Array.from({ length: level }, (_, above) => `${above + 1}`)).join("/")
/** The lowest directory that isn't open while the page is at the bottom, and the one in it. From there it has to find the way back. */
const [ABOVE, BELOW] = [LEVELS - 32, LEVELS - 31]
/** At least as many rows as have become free when a new directory needs one. */
const FREED = 3 * LEVELS
const kept = bytesOf("kept")

const WAYS: Readonly<Record<string, (all: FileRuntime) => Promise<boolean>>> = {
  "remove()": ({ filesystem }) => filesystem.remove(TREE),
  "a folder's unlink()": async ({ filesystem }) => {
    const folder = await filesystem.root("/tmp")
    try {
      return await folder.unlink("tree", { recursive: true })
    } finally {
      await folder.close()
    }
  },
}
/** Each directory has the next one in it, and a file that is newer, so that something is left to do in it on the way back. */
async function deepTree({ inMemory = false } = {}): Promise<FileRuntime> {
  const all = await start()
  const { root, system } = all.beside
  if (inMemory) root.mount("/tmp")
  for (let level = 0; level <= LEVELS; level++) expect(system.mkdir(at(level))).toBe(0)
  for (let level = 0; level <= LEVELS; level++)
    expect(system.write(`${at(level)}/file`, bytesOf("gone"))).toBe(4)
  return all
}
/** A tree with so many levels, which grows at its top, and a file in the lowest one. */
async function tallTree(levels: number): Promise<FileRuntime> {
  const all = await start({ rows: 2 * levels })
  const { system } = all.beside
  expect(system.mkdir(TREE)).toBe(0)
  expect(system.write(`${TREE}/file`, bytesOf("gone"))).toBe(4)
  for (let left = levels - 1; left > 0; left -= PIECE) {
    const bottom = `${OTHER}${"/d".repeat(Math.min(left, PIECE) - 1)}`
    await all.filesystem.mkdirp(bottom)
    expect(system.rename(TREE, `${bottom}/d`)).toBe(0)
    expect(system.rename(OTHER, TREE)).toBe(0)
  }
  return all
}
/** New directories from this level down. The page only opens the lowest one when there is something in it, and then closes `ABOVE`. */
function makeLevels({ beside: { system } }: FileRuntime, first: number): void {
  for (let level = first; level <= LEVELS; level++) expect(system.mkdir(at(level))).toBe(0)
  expect(system.write(`${at(LEVELS)}/file`, bytesOf("gone"))).toBe(4)
}
/** The loop behind both ways, with limits of its own. */
function emptying(
  { files }: FileRuntime,
  limits: ConstructorParameters<typeof Emptying>[2],
): Emptying {
  const steps = new Steps(files)
  const top: Doomed = {
    name: TREE,
    user: 0,
    open: () =>
      steps.attempt(
        () => files.open(ROOT_INO, TREE, TO_EMPTY, 0),
        0,
        (rust, acts) => rust.open(TREE, TO_EMPTY, 0, { acts }),
      ),
    remove: () =>
      steps.attempt(
        () => files.rmdir(ROOT_INO, TREE),
        0,
        (rust, acts) => rust.rmdir(TREE, { acts }),
      ),
  }
  return new Emptying(steps, top, limits)
}
/** A program that removes the same tree in the same order, with one call for each `next`. */
function* removeBranches(
  { beside: { system } }: FileRuntime,
  [branches, levels]: (typeof BRANCHES)[number],
): Generator<undefined, void> {
  for (let branch = 0; branch < branches; branch++) {
    // It opens each directory, reads its names and tries to remove it.
    for (let calls = 3 * (levels + 1); calls > 0; calls--) yield
    for (let level = levels; level >= 0; level--) {
      system.rmdir(`${TREE}/${branch}${"/d".repeat(level)}`)
      yield
      yield
    }
  }
  system.rmdir(TREE)
}
/** `change` comes once, when all below `BELOW` is gone and the page is still in there. */
function whenBelow({ beside, files }: FileRuntime, change: () => void): void {
  let isOver = false
  aroundSteps(files, (step) => {
    if (!isOver && typeof beside.system.stat(at(BELOW + 1)) === "number") {
      isOver = true
      change()
    }
    return step()
  })
}
/** Takes the directory above away, with what is still in it. Answers the row that it had. */
function removeAbove({ beside: { system, world } }: FileRuntime): number {
  const row = world.rowOf(at(ABOVE))
  expect(system.unlink(`${at(ABOVE)}/file`)).toBe(0)
  expect(system.rmdir(at(ABOVE))).toBe(0)
  return row
}
/** A directory with this row, which another one had until now. Its files have the names of those that go. */
function makeInRow({ beside: { system, world } }: FileRuntime, row: number): string {
  for (let turn = 0; turn < FREED; turn++) {
    const path = `${OTHER}${turn}`
    expect(system.mkdir(path)).toBe(0)
    if (world.rowOf(path) !== row) continue
    expect(system.write(`${path}/file`, kept)).toBe(4)
    return path
  }
  throw new Error(`no new directory has row ${row}: something still holds it`)
}

for (const [way, remove] of Object.entries(WAYS)) {
  test(
    `${way} takes a tree away that is deeper than the page may have files open`,
    async () => {
      const all = await start({ pages: PAGES })
      await all.filesystem.mkdirp(`${TREE}/${DEEP_PATH}`)
      const before = all.open()
      let most = 0
      aroundSteps(all.files, (step) => {
        most = Math.max(most, all.open() - before)
        return step()
      })
      expect(await remove(all)).toBe(true)
      expect(all.beside.system.stat(TREE)).toBe(-StoreErrno.NOENT)
      expect(most).toBeGreaterThan(2)
      expect(most).toBeLessThanOrEqual(MOST_OPEN)
    },
    LIMIT_MS,
  )
  test(`${way} takes nothing out of a new directory that has the row of the one above`, async () => {
    // On disk a row is only free when the disk has saved that its file is gone.
    const all = await deepTree({ inMemory: true })
    const { system } = all.beside
    let other = ""
    whenBelow(all, () => {
      const { ino } = all.beside.root.look(at(ABOVE))
      expect(system.rename(at(BELOW), OUT)).toBe(0)
      other = makeInRow(all, removeAbove(all))
      expect(all.beside.root.look(other).ino).not.toBe(ino)
      expect(system.rename(OUT, `${other}/${BELOW}`)).toBe(0)
    })
    expect(await remove(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
    expect(system.stat(`${other}/file`)).toMatchObject({ size: 4 })
    expect(system.stat(`${other}/${BELOW}`)).toBeObject()
  })
  test(`${way} takes nothing out of a directory into which somebody moves the one below`, async () => {
    const all = await deepTree()
    const { system } = all.beside
    expect(system.mkdir(OTHER)).toBe(0)
    expect(system.write(`${OTHER}/file`, kept)).toBe(4)
    whenBelow(all, () => expect(system.rename(at(BELOW), `${OTHER}/${BELOW}`)).toBe(0))
    expect(await remove(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
    expect(system.stat(`${OTHER}/file`)).toMatchObject({ size: 4 })
    expect(system.stat(`${OTHER}/${BELOW}`)).toBeObject()
  })
  test(`${way} goes on when somebody has removed the directories above`, async () => {
    const all = await deepTree()
    const { system } = all.beside
    whenBelow(all, () => {
      expect(system.unlink(`${at(BELOW)}/file`)).toBe(0)
      expect(system.rmdir(at(BELOW))).toBe(0)
      removeAbove(all)
    })
    expect(await remove(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
  })
  test(`${way} goes on however often somebody removes the directories above`, async () => {
    const all = await start()
    const { system } = all.beside
    for (let level = 0; level <= MANY_LEVELS; level++) expect(system.mkdir(at(level))).toBe(0)
    let [lowest, times] = [MANY_LEVELS, 0]
    aroundSteps(all.files, (step) => {
      // The page has removed the lowest one and is in the next one. That goes, and so do all that the page has open, and one more.
      if (lowest > MOST_OPEN && system.stat(at(lowest)) === -StoreErrno.NOENT) {
        for (let left = MOST_OPEN; left > 0; left--) expect(system.rmdir(at(--lowest))).toBe(0)
        lowest--
        times++
      }
      return step()
    })
    expect(await remove(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
    expect(times).toBeGreaterThan(10)
  })
  test(`${way} ends although somebody puts new directories there each time`, async () => {
    const all = await deepTree()
    const { system } = all.beside
    let times = 0
    aroundSteps(all.files, (step) => {
      const isBelow = system.stat(at(BELOW + 1)) === -StoreErrno.NOENT
      if (isBelow && times < MOST_TIMES && system.rename(at(BELOW), `${OUT}${times}`) === 0) {
        makeLevels(all, BELOW)
        times++
      }
      return step()
    })
    expect(await errnoOf(remove(all))).toBe(Errno.ENOTEMPTY)
    expect(times).toBeGreaterThan(1)
    expect(times).toBeLessThan(MOST_TIMES)
  })
  test(`${way} takes nothing out of a volume that comes to a directory above`, async () => {
    const all = await deepTree()
    const { root, system } = all.beside
    whenBelow(all, () => {
      root.mount(at(ABOVE))
      expect(system.write(`${at(ABOVE)}/file`, kept)).toBe(4)
    })
    expect(await errnoOf(remove(all))).toBe(Errno.EBUSY)
    expect(system.stat(`${at(ABOVE)}/file`)).toMatchObject({ size: 4 })
  })
  test(
    `${way} takes away as many levels as a tree may have, and no tree that has more`,
    async () => {
      const all = await tallTree(MOST_LEVELS + 1)
      const { system } = all.beside
      const before = all.open()
      expect(await errnoOf(remove(all))).toBe(Errno.ENOTEMPTY)
      expect(all.open()).toBe(before)
      // One level fewer.
      expect(system.rename(`${TREE}/d`, OTHER)).toBe(0)
      expect(system.rmdir(TREE)).toBe(0)
      expect(system.rename(OTHER, TREE)).toBe(0)
      expect(await remove(all)).toBe(true)
      expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
    },
    LIMIT_MS,
  )
  for (const branches of BRANCHES)
    test(`${way} goes on while a program removes the same ${branches.join(" branches of ")} levels`, async () => {
      const all = await start({ pages: PAGES })
      const [count, levels] = branches
      for (let branch = 0; branch < count; branch++)
        await all.filesystem.mkdirp(`${TREE}/${branch}${"/d".repeat(levels)}`)
      const rival = removeBranches(all, branches)
      aroundSteps(all.files, (step) => {
        rival.next()
        return step()
      })
      expect(await errnoOf(remove(all))).toEqual({ answer: expect.any(Boolean) })
      expect(all.beside.system.stat(TREE)).toBe(-StoreErrno.NOENT)
    })
  test(`${way} lets the page do other things meanwhile`, async () => {
    const all = await deepTree()
    let steps = 0
    aroundSteps(all.files, (step) => {
      // About 50 turns. Bun looks at its timers after every tenth.
      const isLong = steps++ % 5 === 0
      for (const end = performance.now() + LONG_MS; isLong && performance.now() < end;);
      return step()
    })
    let isOver = false
    const first = new Promise<string>((resolve) => {
      setTimeout(() => resolve(isOver ? "the removal" : "the timer"), 0)
    })
    expect(await remove(all)).toBe(true)
    isOver = true
    expect(await first).toBe("the timer")
  })
  test(
    `${way} can come twice at the same time`,
    async () => {
      for (const later of LATER) {
        const all = await start({ pages: PAGES })
        await all.filesystem.mkdirp(`${TREE}/${DEEP_PATH}`)
        const answers = [errnoOf(remove(all))]
        let steps = 0
        aroundSteps(all.files, (step) => {
          if (steps++ === later) answers.push(errnoOf(remove(all)))
          return step()
        })
        await answers[0]
        const said = await Promise.all(answers)
        expect([later, said.length]).toEqual([later, 2])
        expect(said).toContainEqual({ answer: true })
        for (const each of said)
          expect([later, each]).toEqual([later, { answer: expect.any(Boolean) }])
        expect(all.beside.system.stat(TREE)).toBe(-StoreErrno.NOENT)
        await endAll()
      }
    },
    LIMIT_MS,
  )
}

test("a tree that has more levels than one may have stays, and leaves nothing open", async () => {
  const all = await deepTree()
  const { system } = all.beside
  const before = all.open()
  // The top is one of them too.
  const levels = LEVELS + 1
  const removed = emptying(all, { levels: levels - 1, losses: FEW_LOSSES }).run()
  expect(await errnoOf(removed)).toBe(Errno.ENOTEMPTY)
  expect(all.open()).toBe(before)
  expect(system.stat(`${at(LEVELS)}/file`)).toMatchObject({ size: 4 })
  expect(await emptying(all, { levels, losses: FEW_LOSSES }).run()).toBe(true)
  expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
})
test("a removal ends although somebody removes the directories above and makes new ones each time", async () => {
  const all = await deepTree()
  const { system } = all.beside
  let times = 0
  aroundSteps(all.files, (step) => {
    if (times === MOST_TIMES || system.stat(at(BELOW + 1)) !== -StoreErrno.NOENT) return step()
    for (const path of [at(BELOW), at(ABOVE)]) {
      system.unlink(`${path}/file`)
      expect(system.rmdir(path)).toBe(0)
    }
    makeLevels(all, ABOVE)
    times++
    return step()
  })
  const removed = emptying(all, { levels: LEVELS + 1, losses: FEW_LOSSES }).run()
  expect(await errnoOf(removed)).toBe(Errno.ENOTEMPTY)
  expect(times).toBeGreaterThan(FEW_LOSSES)
  expect(times).toBeLessThan(MOST_TIMES)
})
