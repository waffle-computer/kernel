/** What the page removes with all that is in it. Nothing of it goes when the whole can't: a volume keeps its place, and a folder itself. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { StoreErrno } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { afterLook, type Around, aroundLooks, aroundRemoval, aroundSteps } from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

type Program = FileRuntime["beside"]["system"]
const testInRust = test.skipIf(!isInRust())
const [HERE, THERE] = ["/tmp/here", "/tmp/there"] as const

/** `folder/tree` below this directory, as far as it isn't there yet. */
function makeTree(system: Program, top: string): void {
  for (const path of ["", "/folder", "/folder/tree"])
    expect([0, -StoreErrno.EXIST]).toContain(system.mkdir(`${top}${path}`))
}
/**
 * A tree with a file and a volume, in a directory that a program can give another name. The file is older, so whoever empties the tree
 * comes to it first.
 */
async function withVolume() {
  const all = await start()
  const { root, system } = all.beside
  makeTree(system, HERE)
  expect(system.write(`${HERE}/folder/tree/file`, bytesOf("kept"))).toBe(4)
  expect(system.mkdir(`${HERE}/folder/tree/disk`)).toBe(0)
  root.mount(`${HERE}/folder/tree/disk`)
  let [now, next]: readonly string[] = [HERE, THERE]
  let turns = 0
  const turn = (): void => {
    turns++
    expect(system.rename(now!, next!)).toBe(0)
    ;[now, next] = [next, now]
  }
  return { all, turn, turns: () => turns }
}
/** How long the file of the tree is, whatever name the directory above has. */
function sizeOf({ beside }: FileRuntime): number | undefined {
  const found = [HERE, THERE].map((top) => beside.system.stat(`${top}/folder/tree/file`))
  const file = found.find((seen) => typeof seen === "object")
  return typeof file === "object" ? Number(file.size) : undefined
}

test("a folder that somebody has removed can't remove itself", async () => {
  const { beside, filesystem } = await start()
  expect(beside.system.mkdir(HERE)).toBe(0)
  const folder = await filesystem.root(HERE, { binding: "inode" })
  for (const isGone of [false, true]) {
    if (isGone) expect(beside.system.rmdir(HERE)).toBe(0)
    for (const path of [".", "..", "/"])
      expect([path, await errnoOf(folder.unlink(path, { recursive: true }))]).toEqual([
        path,
        Errno.EINVAL,
      ])
  }
  expect(await folder.unlink("none", { recursive: true })).toBe(false)
})
test("a tree with a volume in it stays, and so does a volume", async () => {
  const { all } = await withVolume()
  const folder = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
  for (const path of ["tree", "tree/disk"])
    expect(await errnoOf(folder.unlink(path, { recursive: true }))).toBe(Errno.EBUSY)
  for (const path of ["", "/folder", "/folder/tree", "/folder/tree/disk"])
    expect(await errnoOf(all.filesystem.remove(`${HERE}${path}`))).toBe(Errno.EBUSY)
  expect(sizeOf(all)).toBe(4)
})
testInRust(
  "a volume is seen also when a directory above it gets another name each time",
  async () => {
    const { all, turn, turns } = await withVolume()
    const folder = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
    afterLook(all.files, "tree", turn, 2)
    expect(await errnoOf(folder.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY)
    expect(turns()).toBeGreaterThan(0)
    expect(sizeOf(all)).toBe(4)
  },
)
testInRust(
  "a volume is seen also when a directory above it is elsewhere for a moment",
  async () => {
    const { all, turn, turns } = await withVolume()
    const inRust = all.files.inRust!
    const rmdir = inRust.rmdir.bind(inRust)
    let isElsewhere = false
    const both = (): void => {
      turn()
      isElsewhere = !isElsewhere
    }
    afterLook(all.files, `${HERE}/folder/tree`, both)
    inRust.rmdir = (...given) => {
      if (isElsewhere) both()
      return rmdir(...given)
    }
    expect(await errnoOf(all.filesystem.remove(`${HERE}/folder/tree`))).toBe(Errno.EBUSY)
    expect(turns()).toBeGreaterThan(0)
    expect(sizeOf(all)).toBe(4)
  },
)

const [OTHER, THIRD] = ["/tmp/other", "/tmp/third"] as const
/** More than any removal here has, so a test ends when one goes on for ever. */
const MOST_CALLS = 200
interface Rival {
  readonly what: string
  /** Names that change one after the other. Backwards all is as before. */
  readonly moves: readonly (readonly [from: string, to: string])[]
}
const ANOTHER: Rival = {
  what: "is another one without a volume",
  moves: [
    [HERE, THIRD],
    [OTHER, HERE],
    [THIRD, OTHER],
  ],
}
const RIVALS: readonly Rival[] = [{ what: "is elsewhere", moves: [[HERE, THERE]] }, ANOTHER]
/** Makes a call while the names are as the rival wants them. */
function during({ beside: { system } }: FileRuntime, { moves }: Rival): Around {
  const move = (from: string, to: string): void => expect(system.rename(from, to)).toBe(0)
  return (call) => {
    for (const [from, to] of moves) move(from, to)
    try {
      return call()
    } finally {
      for (const [from, to] of moves.toReversed()) move(to, from)
    }
  }
}
const GAPS = [
  { gap: "a step", between: aroundSteps, isThere: true },
  { gap: "a call of Rust", between: aroundRemoval, isThere: isInRust() },
]
const TREE = `${HERE}/folder/tree`
const WAYS: Readonly<Record<string, (all: FileRuntime) => Promise<boolean>>> = {
  "remove()": ({ filesystem }) => filesystem.remove(TREE),
  "a folder's unlink()": async ({ filesystem }) => {
    const folder = await filesystem.root("/tmp")
    try {
      return await folder.unlink("here/folder/tree", { recursive: true })
    } finally {
      await folder.close()
    }
  },
}
/** A tree without a volume, also when the last removal has found this one. */
function plant({ beside: { system } }: FileRuntime): void {
  makeTree(system, OTHER)
  expect(system.write(`${OTHER}/folder/tree/file`, bytesOf("gone"))).toBe(4)
}
for (const [way, remove] of Object.entries(WAYS))
  for (const rival of RIVALS)
    for (const { gap, between, isThere } of GAPS)
      test.skipIf(!isThere)(
        `${way} keeps a tree with a volume when the directory above ${rival.what} during ${gap}`,
        async () => {
          const { all } = await withVolume()
          const away = during(all, rival)
          let calls = 0
          /** The one call during which it is the wrong directory. */
          let wrong = 0
          between(all.files, (call) => (calls++ === wrong ? away(call) : call()))
          for (; wrong < MOST_CALLS; wrong++) {
            plant(all)
            calls = 0
            // It hears that there is a volume, or that there is no such directory now, or that it is another one.
            expect(await errnoOf(remove(all))).not.toBeInstanceOf(Error)
            expect([wrong, sizeOf(all)]).toEqual([wrong, 4])
            if (calls <= wrong) break
          }
          expect(wrong).toBeGreaterThan(0)
          expect(wrong).toBeLessThan(MOST_CALLS)
        },
      )

/** More than five tries need when a name comes at each step. After so many no more come, so a removal that waits for that ends too. */
const MOST_NAMES = 1000
/** A tree with a file and a directory in which a volume can be mounted. */
async function withPlace(): Promise<FileRuntime> {
  const all = await start()
  const { system } = all.beside
  makeTree(system, HERE)
  expect(system.write(`${TREE}/file`, bytesOf("kept"))).toBe(4)
  expect(system.mkdir(`${TREE}/late`)).toBe(0)
  return all
}
for (const [way, remove] of Object.entries(WAYS)) {
  testInRust(`${way} changes no other directory than the one of its look`, async () => {
    const { all } = await withVolume()
    plant(all)
    // Each look finds the tree without a volume, and each change comes to the one that has one.
    aroundLooks(all.files, during(all, ANOTHER))
    expect(await errnoOf(remove(all))).toBe(Errno.EAGAIN)
    expect(sizeOf(all)).toBe(4)
  })
  testInRust(`${way} sees a volume in a directory that was gone for a moment`, async () => {
    const all = await withPlace()
    const { root, system } = all.beside
    let [isFull, hasCome] = [false, false]
    aroundSteps(all.files, (step) => {
      const answer = step()
      isFull ||= answer === -StoreErrno.NOTEMPTY
      return answer
    })
    aroundLooks(all.files, (look) => {
      if (!isFull || hasCome) return look()
      hasCome = true
      expect(system.rename(HERE, THERE)).toBe(0)
      const facts = look()
      root.mount(`${THERE}/folder/tree/late`)
      expect(system.rename(THERE, HERE)).toBe(0)
      return facts
    })
    expect(await errnoOf(remove(all))).not.toBeInstanceOf(Error)
    expect([hasCome, sizeOf(all)]).toEqual([true, 4])
  })
  test(`${way} sees a volume that comes when the directory was found not to be empty`, async () => {
    const all = await withPlace()
    const { root } = all.beside
    let hasCome = false
    aroundSteps(all.files, (step) => {
      const answer = step()
      if (answer !== -StoreErrno.NOTEMPTY || hasCome) return answer
      hasCome = true
      root.mount(`${TREE}/late`)
      return answer
    })
    expect(await errnoOf(remove(all))).toBe(Errno.EBUSY)
    expect([hasCome, sizeOf(all)]).toEqual([true, 4])
  })
  test(`${way} ends although a program adds a name at each step`, async () => {
    const all = await start()
    const { system } = all.beside
    makeTree(system, HERE)
    expect(system.write(`${TREE}/first`, bytesOf("gone"))).toBe(4)
    let names = 0
    aroundSteps(all.files, (step) => {
      if (names < MOST_NAMES) expect(system.write(`${TREE}/${names++}`, bytesOf("new"))).toBe(3)
      return step()
    })
    expect(await errnoOf(remove(all))).toBe(Errno.ENOTEMPTY)
    expect(names).toBeLessThan(MOST_NAMES)
  })
}

test("a folder's unlink() takes away more names than are read at once", async () => {
  const all = await start()
  const { system } = all.beside
  makeTree(system, HERE)
  // All are names of one file, because so many files with contents would have to be saved in between.
  expect(system.write(`${HERE}/file`, bytesOf("kept"))).toBe(4)
  // One full page with nothing behind it, and more names than five tries take away when each reads only one page.
  for (const count of [256, 1300]) {
    makeTree(system, HERE)
    for (let name = 0; name < count; name++)
      expect(system.link(`${HERE}/file`, `${TREE}/${name}`)).toBe(0)
    expect(await WAYS["a folder's unlink()"]!(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
  }
})
test("a directory that a volume hides goes, unless there is one in it", async () => {
  const { all } = await withVolume()
  const { root, system } = all.beside
  const PLAIN = `${HERE}/folder/plain`
  expect(system.mkdir(PLAIN)).toBe(0)
  expect(system.write(`${PLAIN}/file`, bytesOf("gone"))).toBe(4)
  const hidden = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
  root.mount(`${HERE}/folder`)
  // Now a volume has the path that the hidden directory had.
  expect(system.mkdir(PLAIN)).toBe(0)
  root.mount(PLAIN)
  expect(await hidden.unlink("plain", { recursive: true })).toBe(true)
  expect(await errnoOf(hidden.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY)
  expect(await errnoOf(hidden.stat("plain"))).toBe(Errno.ENOENT)
  expect((await hidden.stat("tree/file")).kind).toBe("file")
  expect(await errnoOf(all.filesystem.remove(PLAIN))).toBe(Errno.EBUSY)
})

test("a directory of /proc can't go", async () => {
  const { filesystem } = await start()
  expect(await errnoOf(filesystem.remove("/proc/sys"))).toBe(Errno.EPERM)
  expect(await filesystem.remove("/proc/none")).toBe(false)
})
