/** When a folder of the computer counts as unmounted. Whoever waited for that may take away the disk that it is on. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { openSync } from "node:fs"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import type { Folders } from "../../../../../../kernel/node/folder/folders.ts"
import type { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { TOP } from "../../../../../../kernel/node/folder/table.ts"
import { Said, Word } from "../../../../../../kernel/node/folder/turn.ts"
import { chooseForFile } from "../../../../scene.ts"
import { sleep } from "../../case.ts"
import { foldersWith, orderOf } from "./in-world.ts"
import { lookedAt, openIn, Tree } from "./tree.ts"

await chooseForFile(afterAll)
const THREAD = 1
/** Longer than anybody looks away who waits for it. */
const SOON_MS = 20
let tree: Tree
let folders: Folders
let threads: ForThreads

beforeEach(() => {
  tree = new Tree()
  folders = foldersWith((shared) => void (threads = shared))
  folders.open(orderOf(tree))
  threads.begin(THREAD)
})
afterEach(() => {
  folders.end()
  tree.remove()
})

test("a folder is unmounted once its threads have closed the files of the programs that have ended", async () => {
  const { table } = threads
  const row = table.take(THREAD)
  const file = openSync(tree.at("file"), "r")
  table.set(row, { file, seen: lookedAt(computer, file), isShut: false })
  let isClosed = false
  const closed = folders.close().then(() => (isClosed = true))
  await sleep(SOON_MS)
  expect(isClosed).toBe(false)
  // The thread is in a call now, which has freed the row and not closed the file yet.
  const turn = table.turnAt(THREAD)
  Atomics.store(turn, Word.IS_BUSY, Said.YES)
  table.drop(table.ticketOf(row))
  table.leave(row)
  await sleep(SOON_MS)
  expect(isClosed).toBe(false)
  computer.close(file)
  Atomics.store(turn, Word.IS_BUSY, Said.NO)
  await closed
  expect(openIn(tree)).toEqual([])
})
test("the page closes the folder itself, also when a thread leaves it later", async () => {
  const { table } = threads
  table.enter(table.ticketOf(TOP))
  const closed = folders.close()
  // Whoever is the last one out gets the descriptor to close.
  expect(table.leave(TOP)).toEqual([])
  await closed
  expect(openIn(tree)).toEqual([])
})
