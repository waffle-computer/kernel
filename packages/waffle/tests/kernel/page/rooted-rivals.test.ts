/** A program changes a name below a folder, right after the page has looked at it. With the core in Rust, that is between two calls. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { ActsAs, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import type { RootedFilesystem } from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { ROOT_INO, StoreErrno } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { afterLook } from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, read, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const testInRust = test.skipIf(!isInRust())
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
    rooted: { how, parent: facts.directoryIno, moved: facts.moved },
  }
  expect(inRust!.makeLater("/tmp/file", later, asSeen)).toBe(-StoreErrno.EXIST)
  expect(await tmp.stat("file")).not.toHaveProperty("pending")
  expect(await read(tmp, "file")).toBe("one")
})
