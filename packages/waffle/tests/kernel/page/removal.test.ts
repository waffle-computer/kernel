/** What the page removes with all that is in it. Nothing of it goes when the whole can't: a volume keeps its place, and a folder itself. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../scene.ts"
import {
  afterLook,
  type Around,
  aroundListing,
  aroundLooks,
  aroundRemoval,
  aroundSteps,
  beforeUnlink,
} from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

type Program = FileRuntime["beside"]["system"]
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
test("a volume is seen also when a directory above it gets another name each time", async () => {
  const { all, turn, turns } = await withVolume()
  const folder = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
  afterLook(all.files, "tree", turn, 2)
  expect(await errnoOf(folder.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY)
  expect(turns()).toBeGreaterThan(0)
  expect(sizeOf(all)).toBe(4)
})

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
const ELSEWHERE: Rival = { what: "is elsewhere", moves: [[HERE, THERE]] }
const RIVALS: readonly Rival[] = [ELSEWHERE, ANOTHER]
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
  { gap: "a step", between: aroundSteps },
  { gap: "a call of Rust", between: aroundRemoval },
]
const TREE = `${HERE}/folder/tree`
type Way = (all: FileRuntime) => Promise<boolean>
const WAYS: Readonly<Record<string, Way>> = {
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
/** An empty directory, a file, and two directories with a file. */
function plantChildren(system: Program): void {
  makeTree(system, HERE)
  expect(system.mkdir(OTHER)).toBe(0)
  for (const name of ["empty", "full", "linked"]) expect(system.mkdir(`${TREE}/${name}`)).toBe(0)
  for (const path of [`${TREE}/file`, `${TREE}/full/file`, `${TREE}/linked/file`, `${OTHER}/file`])
    expect(system.write(path, bytesOf("text"))).toBe(4)
}
/** Each of them that is still there becomes something of another type. */
function replaceChildren(system: Program): void {
  if (system.rmdir(`${TREE}/empty`) === 0) system.write(`${TREE}/empty`, bytesOf("new"))
  if (system.unlink(`${TREE}/file`) === 0) system.mkdir(`${TREE}/file`)
  if (system.rename(`${TREE}/full`, "/tmp/full") === 0) system.write(`${TREE}/full`, bytesOf("new"))
  if (system.rename(`${TREE}/linked`, "/tmp/linked") === 0) system.symlink(OTHER, `${TREE}/linked`)
}
/** A tree without a volume, also when the last removal has found this one. */
function plant({ beside: { system } }: FileRuntime): void {
  makeTree(system, OTHER)
  expect(system.write(`${OTHER}/folder/tree/file`, bytesOf("gone"))).toBe(4)
}
/**
 * The tree stays, and whoever wants it to go hears why: there is a volume, there is no such directory now, or it is another one.
 * `round` is only for the message.
 */
async function mustKeep(all: FileRuntime, remove: Way, round = 0): Promise<void> {
  const heard = await errnoOf(remove(all))
  expect(heard).not.toBeInstanceOf(Error)
  expect([round, heard]).not.toEqual([round, { answer: true }])
  expect([round, sizeOf(all)]).toEqual([round, 4])
}
for (const [way, remove] of Object.entries(WAYS))
  for (const rival of RIVALS)
    for (const { gap, between } of GAPS)
      test(`${way} keeps a tree with a volume when the directory above ${rival.what} during ${gap}`, async () => {
        const { all } = await withVolume()
        const away = during(all, rival)
        let calls = 0
        /** The one call during which it is the wrong directory. */
        let wrong = 0
        between(all.files, (call) => (calls++ === wrong ? away(call) : call()))
        for (; wrong < MOST_CALLS; wrong++) {
          plant(all)
          calls = 0
          await mustKeep(all, remove, wrong)
          if (calls <= wrong) break
        }
        expect(wrong).toBeGreaterThan(0)
        expect(wrong).toBeLessThan(MOST_CALLS)
      })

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
/** Around the one step that comes right after so many directories were found not to be empty. The first one is the tree itself. */
function afterFull({ files }: FileRuntime, count: number, around: Around): void {
  let [full, isOver] = [0, false]
  aroundSteps(files, (step) => {
    if (full === count && !isOver) {
      isOver = true
      return around(step)
    }
    const answer = step()
    if (answer === -StoreErrno.NOTEMPTY) full++
    return answer
  })
}
interface Taker {
  readonly what: string
  readonly says: number
  /** Something of the other one, which is there as long as nobody takes anything out of it. */
  readonly brings: string
  take(all: FileRuntime): void
}
/** How another tree gets the name of the one that goes. */
const TAKERS: readonly Taker[] = [
  {
    what: "an empty directory",
    says: Errno.ESTALE,
    brings: TREE,
    take: ({ beside: { system } }) => makeTree(system, HERE),
  },
  {
    what: "another tree",
    says: Errno.ESTALE,
    brings: `${TREE}/file`,
    take: ({ beside: { system } }) => expect(system.rename(OTHER, HERE)).toBe(0),
  },
  {
    what: "a tree in a volume",
    says: Errno.EXDEV,
    brings: `${TREE}/file`,
    take: ({ beside: { root, system } }) => {
      expect(system.mkdir(HERE)).toBe(0)
      root.mount(HERE)
      makeTree(system, HERE)
      expect(system.write(`${TREE}/file`, bytesOf("kept"))).toBe(4)
    },
  },
]
for (const [way, remove] of Object.entries(WAYS)) {
  test(`${way} sees a volume in a directory that was gone for a moment`, async () => {
    const all = await withPlace()
    const away = during(all, ELSEWHERE)
    afterFull(all, 1, (step) =>
      away(() => {
        const answer = step()
        all.beside.root.mount(`${THERE}/folder/tree/late`)
        return answer
      }),
    )
    await mustKeep(all, remove)
  })
  test(`${way} removes a directory that was gone for a moment`, async () => {
    const all = await withPlace()
    afterFull(all, 1, during(all, ELSEWHERE))
    expect(await remove(all)).toBe(true)
    expect(all.beside.system.stat(TREE)).toBe(-StoreErrno.NOENT)
  })
  test(`${way} says that it hasn't removed what somebody has moved away`, async () => {
    const all = await withPlace()
    afterFull(all, 1, (step) => {
      expect(all.beside.system.rename(HERE, THERE)).toBe(0)
      return step()
    })
    expect(await remove(all)).toBe(false)
    expect(sizeOf(all)).toBe(4)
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
  for (const [above, place] of [TREE, `${TREE}/late`, `${TREE}/late/deep`].entries())
    test(`${way} takes nothing out of a volume that comes to ${place} when that is full`, async () => {
      const all = await withPlace()
      const { root, system } = all.beside
      expect(system.mkdir(`${TREE}/late/deep`)).toBe(0)
      expect(system.write(`${TREE}/late/deep/file`, bytesOf("gone"))).toBe(4)
      afterFull(all, above + 1, (step) => {
        root.mount(place)
        expect(system.write(`${place}/file`, bytesOf("in the volume"))).toBe(13)
        return step()
      })
      // The tree itself is another directory then, and only a folder's way looks why.
      const isOther = place === TREE && way === "remove()"
      expect(await errnoOf(remove(all))).toBe(isOther ? Errno.EXDEV : Errno.EBUSY)
      expect(system.stat(`${place}/file`)).toMatchObject({ size: 13 })
    })
  test(`${way} takes nothing out of a directory whose link comes to the place of a full one`, async () => {
    const all = await withPlace()
    const { system } = all.beside
    makeTree(system, OTHER)
    for (const path of [`${TREE}/late/file`, `${OTHER}/file`])
      expect(system.write(path, bytesOf("kept"))).toBe(4)
    afterFull(all, 2, (step) => {
      expect(system.rename(`${TREE}/late`, THIRD)).toBe(0)
      expect(system.symlink(OTHER, `${TREE}/late`)).toBe(0)
      return step()
    })
    expect(await errnoOf(remove(all))).not.toBeInstanceOf(Error)
    for (const top of [THIRD, OTHER]) expect(system.stat(`${top}/file`)).toMatchObject({ size: 4 })
  })
  for (const { what, says, brings, take } of TAKERS)
    test(`${way} takes only one tree away when ${what} gets its name`, async () => {
      const answers: readonly unknown[] = [{ answer: true }, says]
      const heard = new Set<unknown>()
      let at = 0
      // The other one comes before the first step, before the second one and so on, until the removal has no more.
      for (; at < MOST_CALLS; at++) {
        const all = await withPlace()
        const { system } = all.beside
        plant(all)
        let steps = 0
        aroundSteps(all.files, (step) => {
          if (steps++ !== at) return step()
          expect(system.rename(HERE, THERE)).toBe(0)
          take(all)
          return step()
        })
        const answer = await errnoOf(remove(all))
        heard.add(answer)
        if (steps <= at) break
        const isThere = (path: string): boolean => typeof system.stat(path) === "object"
        expect(answers).toContainEqual(answer)
        // One that comes before the first look is the one to remove. After that it stays, also when the caller hears an error.
        const mayGo = answer !== says && isThere(`${THERE}/folder/tree/file`)
        expect([at, answer, mayGo || isThere(brings)]).toEqual([at, answer, true])
        await endAll()
      }
      expect(heard.has(says)).toBe(true)
      expect(at).toBeGreaterThan(5)
      expect(at).toBeLessThan(MOST_CALLS)
    })
  for (const [where, directory] of [
    ["", TREE],
    [" in a directory of the tree", `${TREE}/below`],
  ] as const)
    test(`${way} ends although a program adds a name at each step${where}`, async () => {
      const all = await start()
      const { system } = all.beside
      makeTree(system, HERE)
      if (directory !== TREE) expect(system.mkdir(directory)).toBe(0)
      expect(system.write(`${directory}/first`, bytesOf("gone"))).toBe(4)
      let names = 0
      aroundSteps(all.files, (step) => {
        if (names < MOST_NAMES)
          expect(system.write(`${directory}/${names++}`, bytesOf("new"))).toBe(3)
        return step()
      })
      expect(await errnoOf(remove(all))).toBe(Errno.ENOTEMPTY)
      expect(names).toBeLessThan(MOST_NAMES)
    })
  test(`${way} also takes away what gets the name of something in the tree`, async () => {
    // The change comes before the first step, before the second one and so on, until the removal has no more.
    for (let at = 0, steps = Infinity; steps > at; at++) {
      const all = await start()
      const { system } = all.beside
      plantChildren(system)
      steps = 0
      aroundSteps(all.files, (step) => {
        if (steps++ === at) replaceChildren(system)
        return step()
      })
      expect([at, await errnoOf(remove(all))]).toEqual([at, { answer: true }])
      expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
      expect(system.stat(`${OTHER}/file`)).toMatchObject({ size: 4 })
      await endAll()
    }
  })
}

// Only this way looks at a path with the core in Rust, and then changes something in a call of its own.
test("a folder's unlink() changes no other directory than its look has found", async () => {
  const { all } = await withVolume()
  plant(all)
  // Each look finds the tree without a volume, and each change comes to the other one.
  aroundLooks(all.files, during(all, ANOTHER))
  expect(await errnoOf(WAYS["a folder's unlink()"]!(all))).toBe(Errno.EAGAIN)
  expect(sizeOf(all)).toBe(4)
})
test("a folder's unlink() takes away many names", async () => {
  const all = await start()
  const { system } = all.beside
  makeTree(system, HERE)
  // All are names of one file, because so many files with contents would have to be saved in between.
  expect(system.write(`${HERE}/file`, bytesOf("kept"))).toBe(4)
  // The second time they are many more than one answer of the kernel has room for.
  for (const count of [256, 1300]) {
    makeTree(system, HERE)
    for (let name = 0; name < count; name++)
      expect(system.link(`${HERE}/file`, `${TREE}/${name}`)).toBe(0)
    expect(await WAYS["a folder's unlink()"]!(all)).toBe(true)
    expect(system.stat(TREE)).toBe(-StoreErrno.NOENT)
  }
})
for (const [way, remove] of Object.entries(WAYS))
  test(`${way} reads the names of a directory once`, async () => {
    const all = await start()
    const { system } = all.beside
    makeTree(system, HERE)
    expect(system.write(`${HERE}/file`, bytesOf("kept"))).toBe(4)
    expect(system.mkdir(`${TREE}/first`)).toBe(0)
    let names = 0
    const readings: { parts: number; unlinks: number }[] = []
    beforeUnlink(all.files, () => readings.at(-1)!.unlinks++)
    aroundListing(all.files, (read, isFirst) => {
      if (isFirst) readings.push({ parts: 0, unlinks: 0 })
      readings.at(-1)!.parts++
      // A little more than one part arrives before each read.
      for (const enough = Math.min(names + 300, MOST_NAMES); names < enough; names++)
        expect(system.link(`${HERE}/file`, `${TREE}/name-${names}`)).toBe(0)
      return read()
    })
    expect(await remove(all)).toBe(true)
    // Names added after the first part wait for the next try.
    expect(readings).toEqual([
      { parts: 2, unlinks: 300 },
      { parts: 3, unlinks: 600 },
      { parts: 1, unlinks: 100 },
    ])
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
