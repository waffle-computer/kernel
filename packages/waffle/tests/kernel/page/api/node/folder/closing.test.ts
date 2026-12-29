/**
 * When a folder of the computer counts as unmounted: whoever waited for that may take away the disk that it is on. And what is closed when
 * the runtime is over before a thread is.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { openSync } from "node:fs"
import {
  type Computer,
  computer,
  For,
  type Seen,
} from "../../../../../../kernel/node/folder/computer.ts"
import type { Folders } from "../../../../../../kernel/node/folder/folders.ts"
import type { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { OpenFiles } from "../../../../../../kernel/node/folder/open-files.ts"
import { TOP } from "../../../../../../kernel/node/folder/table.ts"
import { Said, Turn, Word } from "../../../../../../kernel/node/folder/turn.ts"
import { chooseForFile } from "../../../../scene.ts"
import { sleep } from "../../case.ts"
import { foldersWith, orderOf } from "./in-world.ts"
import { computerWith, filesIn, lookedAt, openIn, Tree } from "./tree.ts"

await chooseForFile(afterAll)
const THREAD = 1
/** Longer than anybody looks away who waits for it. */
const SOON_MS = 20
/** Only locks ask which file it is, and nobody locks it here. */
const NOBODY = { dev: 0n, ino: 0n } as Seen
let tree: Tree
let folders: Folders
let threads: ForThreads
/** How the page and the thread close a file. */
let close: Computer["close"]
const own = { close: (file: number) => close(file) }

beforeEach(() => {
  tree = new Tree()
  close = computer.close
  folders = foldersWith((shared) => void (threads = shared), own)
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
/** The folder as the thread has it. */
function inThread(): OpenFiles {
  const { table } = threads
  const open = new OpenFiles(() => {
    throw new Error("it knows its table")
  }, computerWith(own))
  open.share({ table, turn: new Turn(table.turnAt(THREAD)), thread: THREAD })
  return open
}
const openFile = (open: OpenFiles): number =>
  open.open(
    () => openSync(tree.at("file"), "r"),
    NOBODY,
    (ticket) => ticket,
  )
/** What a thread closes in one go. */
const CLOSED: Readonly<Record<string, (open: OpenFiles) => readonly number[]>> = {
  "two files": (open) => [openFile(open), openFile(open)],
  // As when a program has changed whether it writes at the end.
  "a file with two descriptors": (open) => {
    const ticket = openFile(open)
    expect(open.using(ticket, (row) => open.makeFor(row, true, For.READING))).toBe(0)
    return [ticket]
  },
}
/** What becomes of the thread once the computer has closed the first of them. */
const Then = { GOES_ON: "goes on", IS_GONE: "is gone" } as const
test.each(
  Object.entries(CLOSED).flatMap(([what, opens]) =>
    Object.values(Then).map((then) => [what, then, opens] as const),
  ),
)(
  "%s are closed once when the runtime is over while a thread closes the first, and then it %s",
  (_, then, opens) => {
    const open = inThread()
    for (const ticket of opens(open)) open.closeLater(ticket)
    const files = filesIn(tree)
    const closed: number[] = []
    const gone = new Error("nothing runs in this thread any more")
    close = (file) => {
      const isFirst = closed.push(file) === 1
      // The computer takes so long for it that nobody waits for the thread any more.
      if (isFirst) folders.end()
      const errno = computer.close(file)
      if (isFirst && then === Then.IS_GONE) throw gone
      return errno
    }
    const goesOn = (): void => open.closeNow()
    if (then === Then.IS_GONE) expect(goesOn).toThrow(gone)
    else goesOn()
    threads.ended(THREAD)
    expect(files.length).toBe(3)
    expect(closed.toSorted()).toEqual(files.toSorted())
  },
)
test("a file that a thread still uses when the runtime is over is closed when the thread is through with it", () => {
  const open = inThread()
  open.using(openFile(open), (row) => {
    folders.end()
    expect(openIn(tree)).toEqual([tree.at("file")])
    expect(open.fileOf(row)).toBe(filesIn(tree)[0]!)
  })
  expect(openIn(tree)).toEqual([])
})
test("only the page closes the folder itself, also when a thread is in it and the runtime is over", () => {
  const { table } = threads
  table.enter(table.ticketOf(TOP))
  folders.end()
  expect(table.leave(TOP)).toEqual([])
  computer.close(table.fileOf(TOP))
  expect(openIn(tree)).toEqual([])
})
