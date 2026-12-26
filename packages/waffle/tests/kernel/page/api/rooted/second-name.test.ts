/** A file of the system can have a second name in a program's directory. That gives the program no power over the file. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { bytesOf, endAll, read, start, visible } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const GIT = "/usr/bin/git"
const REFUSED: readonly unknown[] = [Errno.EACCES, Errno.EPERM]
const CASES: Readonly<Record<string, (root: RootedFilesystem) => Promise<unknown>>> = {
  "its mode": (root) => root.chmod("second", 0o777),
  "its times": (root) => root.setTimes("second", { mtimeNs: 5n }),
  "its contents": (root) => root.open("second", { access: "write" }),
  "its contents, emptied": (root) => root.open("second", { access: "write", truncate: true }),
  // Its bytes would come out to whoever may see what the page does with them.
  "its bytes": (root) => root.readFile("second"),
}
for (const [what, call] of Object.entries(CASES))
  test(`the page cannot be led to ${what}`, async () => {
    const { filesystem, beside } = await start()
    beside.root.mkdir("/usr/bin")
    beside.root.put(GIT, bytesOf("the real git"), 0o700)
    await filesystem.mkdirp("/work/dir")
    expect(beside.root.link(GIT, "/work/dir/second")).toBe(0)
    const top = await filesystem.root("/")
    const before = await top.stat(GIT)
    const root = await filesystem.root("/work/dir")
    expect(REFUSED).toContain(await errnoOf(call(root)))
    expect(await top.stat(GIT)).toEqual(before)
    // With another name in its own place, the file is the system's, and the page is root there.
    await top.link(GIT, "/usr/bin/other")
    await top.chmod("/usr/bin/other", 0o755)
    expect((await top.stat(GIT)).mode).toBe(0o755)
    // To replace the second name changes nothing about the first.
    await root.replaceFile("second", bytesOf("the program's"), visible("1"))
    expect(await read(root, "second")).toBe("the program's")
    expect(await read(top, GIT)).toBe("the real git")
  })
