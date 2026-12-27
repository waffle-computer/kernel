/** Files of a folder are only found by their descriptors in `/proc`, so nothing is mounted where that is something else. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { Errno } from "../../../../../../vfs/errno.ts"
import { type Computer, computer } from "../../../../../../kernel/node/folder/computer.ts"
import { System } from "../../../../../../kernel/node/folder/systems.ts"
import { chooseForFile } from "../../../../scene.ts"
import { foldersWith, orderOf } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

await chooseForFile(afterAll)
let tree: Tree
beforeEach(() => void (tree = new Tree()))
afterEach(() => tree.remove())

/** What mounting says there, or nothing when it is done. */
function said(own: Partial<Computer>): unknown {
  const folders = foldersWith(() => {}, own)
  try {
    folders.open(orderOf(tree))
    return undefined
  } catch (error) {
    return error
  } finally {
    folders.end()
  }
}
const REFUSED = {
  errno: Errno.ENOTSUP,
  message: "A folder of the computer needs /proc of this process",
}

test("a folder is mounted where `/proc` is this process's own", () => {
  expect(said({})).toBeUndefined()
  expect(openIn(tree)).toEqual([])
})
test("no folder is mounted where `/proc` is another file system or can't be asked", () => {
  for (const system of [System.EXT4, -Errno.ENOENT])
    expect(said({ systemOfNames: () => system })).toMatchObject(REFUSED)
  expect(openIn(tree)).toEqual([])
})
test("no folder is mounted where `/proc` is of another process, which has other files or none", () => {
  const other = computer.openTop(tree.outside)
  for (const seen of [computer.look(other), -Errno.ENOENT])
    expect(said({ lookByName: () => seen })).toMatchObject(REFUSED)
  computer.close(other)
  expect(openIn(tree)).toEqual([])
})
