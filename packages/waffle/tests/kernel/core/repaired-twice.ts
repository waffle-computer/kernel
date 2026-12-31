/**
 * A Worker ends in the middle of a change of files, at every step. Whoever takes the lock from it ends too, at every step of that, also
 * between two words that it puts back. The third one has to leave the same tables as if the second had finished: no reader waits for a
 * file or a name for good, and nothing is left to undo. In a process of its own:
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/repaired-twice.ts [CALL...]`.
 */
import { repair, stopEverywhere, STOPS } from "../../../../../lab/combined/core/stops.ts"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { copyInto, copyOf, differences, tablesOf } from "../compared-tables.ts"
import { answering, GONE, newWorker, stopClock, type World } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { stopped } from "./stopped.ts"
import { chooseCore, COUNTS, stateOf } from "./version.ts"

const MOST_SHOWN = 20
/** Those that change a file, a name or both, in one change or in several. */
const CALLS = [
  "make a file",
  "make a file when the disk has everything",
  "make a file through a link",
  "empty a file",
  "remove a file",
  "give a file another name",
  "rename a directory",
  "rename a file onto another",
  "close the last of an unlinked file",
  "set the times of a file",
  "write behind the end of a file",
  "write into a new file",
  "long write",
  "ftruncate to less",
  "ftruncate to more",
  "unlink of a file that is open",
  "rename onto one that somebody has open",
] as const

class Ended extends Error {}
const wrong: string[] = []
/** Changes that were cut short in the middle, those that were done but for their readers, and how often the second one ended. */
const count = { undone: 0, finished: 0, ends: 0 }

/** The second one takes the lock from `gone`, and ends after so many steps. False when it was done before. */
function endsAfter(steps: number, { kernel, at, tasks }: World, gone: number): boolean {
  let left = Infinity
  const second = newWorker(kernel.memory, at, GONE, tasks, () => {
    if (left-- === 0) throw new Ended()
  })
  left = steps
  try {
    answering.takeOver(second, gone)
    return false
  } catch (error) {
    if (!(error instanceof Ended)) throw error
    return true
  }
}
/** What still keeps readers or the next change waiting. */
function unfinished({ store, at }: World): readonly string[] {
  const isOdd = (word: number): boolean => (store[word]! & 1) !== 0
  const said = [
    store[Head.LOCK] !== 0 && `the lock is with ${store[Head.LOCK]}`,
    store[Head.UNDO] !== 0 && `${store[Head.UNDO]} words are left to undo`,
    isOdd(Head.NAMES) && "names are open",
    isOdd(Head.MOVED) && "names that move are open",
  ]
  for (let ino = 1; ino < store[Head.INODE_HIGH]!; ino++)
    said.push(isOdd(at.inode + ino * InodeField.WORDS + InodeField.SEQ) && `inode ${ino} is open`)
  return said.filter((text) => text !== false)
}

const once = repair.with
repair.with = (judge, gone) => {
  const live = tablesOf(judge)
  const left = copyOf(live)
  const undo = judge.store[Head.UNDO]!
  if (undo > 0) count.undone++
  if (undo < 0) count.finished++
  once(judge, gone)
  const repaired = copyOf(live)
  // Notes about the lost ones, which `once` keeps as they were.
  const notes = COUNTS.concat(stateOf(gone), stateOf(GONE))
  copyInto(live, left)
  for (let steps = 0; endsAfter(steps, judge, gone); steps++) {
    const { lockHolder } = judge
    if (lockHolder !== 0) once(judge, lockHolder - 1)
    for (const note of notes) judge.words[note] = repaired.kernel[note]!
    const bad = unfinished(judge).concat(differences(live, repaired, true))
    for (const text of bad)
      wrong.push(`${undo} words to undo, and the second one ended at step ${steps}: ${text}`)
    count.ends++
    copyInto(live, left)
  }
  copyInto(live, repaired)
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
const only = process.argv.slice(2)
for (const name of only.length > 0 ? only : CALLS) {
  const [before, begun] = [wrong.length, performance.now()]
  const { bad } = STOPS.includes(name) ? stopEverywhere([name]) : await stopped(0, 1, name)
  wrong.push(...bad)
  const took = Math.round(performance.now() - begun)
  console.log(
    `${wrong.length === before ? "ok" : "WRONG"} ${name}, ${count.ends} ends so far, ${took} ms`,
  )
}
console.log(JSON.stringify(count))
if (Object.values(count).includes(0)) wrong.push("one kind never came up")
for (const text of wrong.slice(0, MOST_SHOWN)) console.log(`WRONG: ${text}`)
process.exitCode = wrong.length === 0 ? 0 : 1
