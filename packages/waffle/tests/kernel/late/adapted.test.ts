/** The table of files with an adapter, as the page and a Worker see it. */
import { expect, test } from "bun:test"
import { Adapted, type AdaptedFile, makeAdapted, NO_ADAPTER } from "../../../kernel/late/adapted.ts"
import { newStat, Time } from "../../../kernel/tables/files.ts"
import { versionOf } from "../../../kernel/worker/task/program-facts.ts"

const [BUN, BASH] = [1, 2]
const WORDS = [Time.CONTENTS, Time.CONTENTS + 1]
/** Its contents are those of one moment. */
function file(ino: number, changed = 1, volume = 0): AdaptedFile {
  const { times } = newStat()
  times[Time.CONTENTS] = changed
  return { volume, ino, times }
}
function tables() {
  const buffer = makeAdapted()
  const worker = new Adapted(buffer)
  /** What a Worker finds that is about to start this file. */
  const known = (file: AdaptedFile): number => worker.of({ ...file, version: versionOf(file) })
  return { page: new Adapted(buffer), known }
}

test("a Worker knows the adapter of exactly the file and the contents that the page named", () => {
  const { page, known } = tables()
  expect(known(file(7))).toBe(NO_ADAPTER)
  page.add(file(7), BUN)
  page.add(file(8), BASH)
  expect([file(7), file(8)].map(known)).toEqual([BUN, BASH])
  const others = [file(9), file(7, 2), file(7, 1, 1), file(0, 0)]
  expect(others.map(known)).toEqual(others.map(() => NO_ADAPTER))
})
test("each word of the time counts, and other times don't", () => {
  const { page, known } = tables()
  page.add(file(7), BUN)
  for (const word of newStat().times.keys()) {
    const other = file(7)
    other.times[word]! += 1
    expect(known(other)).toBe(WORDS.includes(word) ? NO_ADAPTER : BUN)
  }
})
test("what is taken back is gone, once, and its row is free for another file", () => {
  const { page, known } = tables()
  const undo = page.add(file(7), BUN)!
  page.add(file(8), BUN)
  undo()
  expect([file(7), file(8)].map(known)).toEqual([NO_ADAPTER, BUN])
  page.add(file(9), BASH)
  // It is the row of another one by now.
  undo()
  expect([file(7), file(8), file(9)].map(known)).toEqual([NO_ADAPTER, BUN, BASH])
})
test("a full table takes no more, and one that is taken back makes room", () => {
  const { page, known } = tables()
  const undos: (() => void)[] = []
  for (let ino = 1; ; ino++) {
    const undo = page.add(file(ino), BUN)
    if (!undo) break
    undos.push(undo)
  }
  const last = file(undos.length + 1)
  expect(known(file(undos.length))).toBe(BUN)
  expect(known(last)).toBe(NO_ADAPTER)
  undos[3]!()
  expect(page.add(last, BASH)).toBeDefined()
  expect(known(last)).toBe(BASH)
  expect(page.add(file(undos.length + 2), BASH)).toBeUndefined()
})
