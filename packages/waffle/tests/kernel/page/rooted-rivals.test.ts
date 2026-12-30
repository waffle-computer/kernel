/** A program changes a name below a folder, right after the page has looked at it. With the core in Rust, that is between two calls. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { ActsAs, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import type { RootedFilesystem } from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { ROOT_INO, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { afterLook, beforeRename } from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, read, start, visible } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const testInRust = test.skipIf(!isInRust())
/** With `inode` a folder doesn't notice by itself that names have moved. */
const BINDINGS = ["entry", "inode"] as const
const LATE = { mode: 0o640, size: 3n, sha256: "3".repeat(64) } as const
/** Everybody may change names in `/tmp`, and this file is the programs' user's. */
async function withFile(): Promise<{ all: FileRuntime; tmp: RootedFilesystem }> {
  const all = await start()
  expect(all.beside.user.write("/tmp/file", bytesOf("one"))).toBe(3)
  return { all, tmp: await all.filesystem.root("/tmp") }
}

testInRust(
  "the page looks again when a program was faster, and goes by what is there then",
  async () => {
    const { all, tmp } = await withFile()
    const { files, beside } = all
    const { user } = beside
    afterLook(files, "file", () => expect(user.append("/tmp/file", bytesOf(" two"))).toBe(4))
    await tmp.chmod("file", 0o600)
    expect(await tmp.stat("file")).toMatchObject({ mode: 0o600, size: 7n })

    afterLook(files, "file", () => {
      expect(user.unlink("/tmp/file")).toBe(0)
      expect(user.write("/tmp/file", bytesOf("another"))).toBe(7)
    })
    expect(await tmp.unlink("file")).toBe(true)
    expect(await tmp.unlink("file")).toBe(false)

    afterLook(files, "dir", () => expect(user.mkdir("/tmp/dir")).toBe(0))
    expect(await errnoOf(tmp.mkdir("dir"))).toBe(Errno.EEXIST)
    afterLook(files, "late", () => expect(user.write("/tmp/late", bytesOf("theirs"))).toBe(6))
    expect(await errnoOf(tmp.createPending("late", LATE))).toBe(Errno.EEXIST)
    expect(await read(tmp, "late")).toBe("theirs")
  },
)
testInRust("a directory that takes the place of another one is there all the time", async () => {
  const all = await start()
  const { files, filesystem } = all
  const { user } = all.beside
  const swap = (): void => {
    expect(user.mkdir("/tmp/other")).toBe(0)
    expect(user.write("/tmp/other/file", bytesOf("new"))).toBe(3)
    expect(user.rename("/tmp/other", "/tmp/dir")).toBe(0)
  }
  expect(user.mkdir("/tmp/dir")).toBe(0)
  afterLook(files, "/tmp/dir", swap)
  expect(await read(await filesystem.root("/tmp/dir"), "file")).toBe("new")

  for (const binding of BINDINGS) {
    const tmp = await filesystem.root("/tmp", { binding })
    expect(user.unlink("/tmp/dir/file")).toBe(0)
    afterLook(files, "dir", swap)
    expect(await tmp.unlink("dir", { recursive: true })).toBe(true)
    expect(await tmp.unlink("dir", { recursive: true })).toBe(false)
    expect(user.mkdir("/tmp/dir")).toBe(0)
    expect(user.write("/tmp/dir/file", bytesOf("old"))).toBe(3)
  }
})
for (const binding of BINDINGS)
  testInRust(
    `all directories of a path are made, also when one goes away, ${binding}`,
    async () => {
      const all = await start()
      const { user } = all.beside
      const tmp = await all.filesystem.root("/tmp", { binding })
      expect(user.mkdir("/tmp/a")).toBe(0)
      afterLook(all.files, "a/b", () => expect(user.rmdir("/tmp/a")).toBe(0))
      await tmp.mkdir("a/b", { recursive: true })
      expect((await tmp.stat("a/b")).kind).toBe("directory")
    },
  )
/** Where a link leads that somebody turns, and what it leads to then. */
const TURNS = {
  "from one new name to another": { from: "a", to: "b", has: [] },
  "from its own name to a new one": { from: undefined, to: "b", has: [] },
  "from one name of a file to its other one": { from: "a", to: "b", has: ["a", "b"] },
} as const
/** Behind a link of a user the page loses the rights of root. Behind one of the system, in a directory of the system, it keeps them. */
const PLACES = { user: "/tmp", system: "/srv" } as const
for (const [what, { from, to, has }] of Object.entries(TURNS))
  for (const who of ["user", "system"] as const)
    for (const binding of BINDINGS)
      testInRust(
        `a replaced file is told by the name that it has: ${what}, ${who}, ${binding}`,
        async () => {
          const all = await start()
          const by = all.beside[who]
          const top = PLACES[who]
          if (who === "system") expect(by.mkdir(top)).toBe(0)
          const root = await all.filesystem.root(top, { binding })
          const [first, ...others] = has
          if (first) expect(by.write(`${top}/${first}`, bytesOf("old"))).toBe(3)
          for (const other of others) expect(by.link(`${top}/${first}`, `${top}/${other}`)).toBe(0)
          if (from) expect(by.symlink(from, `${top}/link`)).toBe(0)
          let isTurned = false
          beforeRename(all.files, () => {
            if (from) expect(by.unlink(`${top}/link`)).toBe(0)
            expect(by.symlink(to, `${top}/link`)).toBe(0)
            isTurned = true
          })
          const how = { ...visible("one"), followFinalSymlink: true }
          const { version } = await root.replaceFile("link", bytesOf("new"), how)
          expect(isTurned).toBe(true)
          expect((await root.stat(to)).version).toEqual(version)
          expect(await read(root, to)).toBe("new")
          if (first) expect(await read(root, first)).toBe("old")
        },
      )
for (const binding of BINDINGS)
  testInRust(
    `a file is only replaced as the entry that the caller has seen, ${binding}`,
    async () => {
      const all = await start()
      const { user } = all.beside
      const tmp = await all.filesystem.root("/tmp", { binding })
      expect(user.write("/tmp/file", bytesOf("one"))).toBe(3)
      expect(user.link("/tmp/file", "/tmp/second")).toBe(0)
      expect(user.symlink("file", "/tmp/link")).toBe(0)
      const { version: ifVersion } = await tmp.stat("file")
      beforeRename(all.files, () => {
        expect(user.unlink("/tmp/link")).toBe(0)
        expect(user.symlink("second", "/tmp/link")).toBe(0)
      })
      const how = { ...visible("one"), followFinalSymlink: true, ifVersion }
      expect(await errnoOf(tmp.replaceFile("link", bytesOf("new"), how))).toBe(Errno.ESTALE)
      for (const name of ["file", "second"]) expect(await read(tmp, name)).toBe("one")
    },
  )
testInRust("no file for later is made where the page has seen one", async () => {
  const { all, tmp } = await withFile()
  const { inRust } = all.files
  const how = PathHow.IS_ROOTED
  const facts = inRust!.look("/tmp/file", { how })
  if (typeof facts !== "object") throw new Error(`no look: ${facts}`)
  const later = { mode: 0o640, size: 3, source: await sourceOf(bytesOf("new")) }
  const asSeen = {
    acts: ActsAs.User,
    from: ROOT_INO,
    expected: facts.stat,
    rooted: { how, moved: facts.moved, end: { directory: facts.directoryIno, name: facts.name } },
  }
  expect(inRust!.makeLater("/tmp/file", later, asSeen)).toBe(-StoreErrno.EXIST)
  expect(await tmp.stat("file")).not.toHaveProperty("pending")
  expect(await read(tmp, "file")).toBe("one")
})
