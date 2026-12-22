/**
 * Stop each of the five calls at every single step, as if its Worker were ended there. Another Worker then settles what
 * was left half done with the TypeScript code. The tables must be whole, and as they were before the call or as they
 * are after it. Usage: bun steps.ts [notes]
 *
 * With `notes`, one entry of the undo list is missing each time. Some stop has to show that, or the test proves little.
 */
import { Files } from "../combined/files.ts"
import { Open } from "../abi/wire.ts"
import { DentryField as D, DiskState, HandleField as H, Head, InodeField as I, PageField } from "../files/src/shared/layout.ts"
import { DupFlag, FOLLOW, STAT_BYTES, type Version } from "../combined/core/five.ts"
import { AT_CWD, broken, clock, copyOf, differences, LONG, makeWorld, OTHER, restore, stopClock, tablesOf, WORKER, type World } from "../combined/core/world.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { F, FILE_BASE, P, PROC_BASE } from "../combined/kernel/layout.ts"
import { bufferOf } from "../combined/kernel/memory.ts"
import { rustChecked } from "./version.ts"

const PATH_AT = 1024
const OUT_AT = 8192
const READ = 0x2
const WRITE = 0x40
const EPOCH = 1_700_000_000_000
const encoder = new TextEncoder()
type Call = (world: World) => number

function open(path: string, oflags = 0, rights = READ, mode = 0o644, fdflags = 0): Call {
  return (world) => {
    world.guest.bytes.set(encoder.encode(path), PATH_AT)
    const errno = world.five.open(AT_CWD, FOLLOW, PATH_AT, path.length, oflags, rights, fdflags, mode, OUT_AT)
    return errno === 0 ? world.guest.view.getInt32(OUT_AT, true) : -errno
  }
}
const mask = (how: number, bits: bigint): Call => (world) => {
  world.guest.view.setBigUint64(PATH_AT, bits, true)
  return world.five.mask(how, PATH_AT, OUT_AT)
}
const closeBoth: Call = ({ five }) => five.close(0) + five.close(1)
const unlink = (path: string): Call => ({ calls, tasks }) => calls.unlink(tasks[0]!, AT_CWD, path)
const unlinkBoth: Call = (world) => unlink("/open/x")(world) + unlink("/open/y")(world)
const unlinkLong: Call = (world) => unlink(`/open/1${LONG}-${LONG}`)(world) + unlink(`/open/2${LONG}-${LONG}`)(world)
interface Case { readonly name: string; readonly before: readonly Call[]; readonly call: Call; readonly result: number }
const CASES: readonly Case[] = [
  { name: "open", before: [], call: open("/etc/passwd"), result: 0 },
  { name: "open a directory for its name", before: [], call: open("/home/u/pub", Open.PATH | Open.CLOEXEC, 0), result: 0 },
  { name: "open that fails", before: [], call: open("/not/there"), result: -44 },
  { name: "open makes a file", before: [], call: open("/open/made", Open.CREAT, WRITE), result: 0 },
  { name: "open makes a file with a long name", before: [], call: open(`/open/${LONG}-${LONG}-${LONG}`, Open.CREAT | Open.EXCL, WRITE), result: 0 },
  { name: "open makes a file where links lead", before: [], call: open("/open/new", Open.CREAT, WRITE), result: 0 },
  // Of two, so that the lists of free rows go on behind the one that is taken.
  { name: "open makes a file in rows that were used before", before: [open("/open/x", Open.CREAT, WRITE), open("/open/y", Open.CREAT, WRITE), closeBoth, unlinkBoth], call: open("/open/z", Open.CREAT, WRITE), result: 0 },
  { name: "open makes a file with a long name in rows that were used before", before: [open(`/open/1${LONG}-${LONG}`, Open.CREAT, WRITE), open(`/open/2${LONG}-${LONG}`, Open.CREAT, WRITE), closeBoth, unlinkLong], call: open(`/open/3${LONG}-${LONG}`, Open.CREAT, WRITE), result: 0 },
  { name: "open finds a file that O_EXCL does not want", before: [], call: open("/open/a", Open.CREAT | Open.EXCL, WRITE), result: -20 },
  { name: "open empties an empty file", before: [open("/open/empty", Open.CREAT, WRITE)], call: open("/open/empty", Open.TRUNC, WRITE), result: 1 },
  { name: "open with a row that was used before", before: [open("/open/b"), open("/open/a"), ({ five }) => five.close(0), open("/open/a"), ({ five }) => five.close(0)], call: open("/open/b"), result: 0 },
  { name: "dup", before: [open("/open/a")], call: ({ five }) => five.dup(0, 3, DupFlag.CLOEXEC), result: 3 },
  { name: "dup2 onto a free descriptor", before: [open("/open/a")], call: ({ five }) => five.dup(0, 7, DupFlag.EXACT), result: 7 },
  { name: "dup2 onto an open one", before: [open("/open/a"), open("/open/b")], call: ({ five }) => five.dup(0, 1, DupFlag.EXACT), result: 1 },
  { name: "dup2 onto one of the same file", before: [open("/open/a"), ({ five }) => five.dup(0, 0, 0)], call: ({ five }) => five.dup(0, 1, DupFlag.EXACT), result: 1 },
  { name: "dup that fails", before: [], call: ({ five }) => five.dup(5, 0, 0), result: -8 },
  { name: "close one of two", before: [open("/open/a"), ({ five }) => five.dup(0, 0, 0)], call: ({ five }) => five.close(0), result: 0 },
  { name: "close the last", before: [open("/open/a")], call: ({ five }) => five.close(0), result: 0 },
  { name: "close that fails", before: [], call: ({ five }) => five.close(9), result: 8 },
  { name: "sigprocmask", before: [], call: mask(0, 0x5002n), result: 0 },
  { name: "sigprocmask that uncovers nothing", before: [mask(0, 0x5002n)], call: mask(1, 0x5000n), result: 0 },
  { name: "stat", before: [], call: (world) => {
    world.guest.bytes.set(encoder.encode("/homel/pub/deep"), PATH_AT)
    return world.five.stat(AT_CWD, FOLLOW, PATH_AT, 15, OUT_AT, STAT_BYTES)
  }, result: 0 },
]

stopClock()
class Stopped extends Error {}
/** Steps that may still pass. */
let left = Infinity
await rustChecked.load!()
const rust: Version = {
  name: "rust",
  start: (calls) => rustChecked.start(calls, () => {
    if (left-- <= 0) throw new Stopped()
  }),
}
const stopAt = (step: number): void => void (left = step)
const run = (world: World, call: Call): number | undefined => {
  try {
    return call(world)
  } catch (error) {
    if (error instanceof Stopped) return undefined
    throw error
  }
}
/** Settle as another Worker does when it finds the lock with one that has ended. Above 0: undone, below: finished. */
function settle(kernel: Kernel, files: Files): number {
  if (kernel.mutex.holder !== WORKER + 1) return 0
  kernel.mutex.takeOver()
  const settled = files.mend()
  kernel.mutex.drop()
  return settled
}
const diskState = ({ words, files: { at } }: World): number => words[at.base + Head.DISK_IDLE]!
const apart = (one: World, two: World): string[] => differences(tablesOf(one), tablesOf(two), true).filter((line) => !line.startsWith(TOLD))
/** Whether the disk Worker was told is looked at on its own. */
const TOLD = `store head 0, word ${Head.DISK_IDLE}:`

/** The call comes so many milliseconds after the tables were made, so that both words of a time change. */
const LATER = 1_000_000_001
function readyFor(before: readonly Call[], durable: boolean): World {
  clock.now = EPOCH
  stopAt(Infinity)
  const world = makeWorld(rust, durable)
  for (const prepare of before) prepare(world)
  if (durable) world.words[world.files.at.base + Head.DISK_IDLE] = DiskState.IDLE
  return world
}
const ENTRY_WORDS = 2
/** Which field of which table a word is. */
function fieldOf({ at }: World, word: number): string {
  const inStore = word - at.base
  const tables = [
    ["page entry", at.pageTable, PageField.WORDS], ["handle", at.handle, H.WORDS], ["name", at.dentry, D.WORDS], ["inode", at.inode, I.WORDS],
    ["bucket", at.buckets, 1], ["store head", 0, Infinity],
  ] as const
  const table = tables.find(([, from]) => inStore >= from)
  if (table) return `${table[0]} ${(inStore - table[1]) % table[2]}`
  return word >= FILE_BASE ? `file ${(word - FILE_BASE) % F.WORDS}` : `process ${(word - PROC_BASE) % P.WORDS}`
}
/** Leave out each word that `call` notes, one at a time. Whether some stop shows that, by field. */
function missed({ before, call }: Case, shown: Map<string, boolean>): void {
  const [world, untouched, done] = [readyFor(before, true), readyFor(before, true), readyFor(before, true)]
  clock.now += LATER
  stopAt(Infinity)
  call(done)
  const { files: { at }, kernel: { memory }, words } = world
  const live = tablesOf(world)
  const start = copyOf(live)
  const other = new Kernel(memory, at, OTHER)
  const files = new Files(bufferOf(memory), at, OTHER + 1)
  other.handles = files
  const list = words.subarray(at.base + at.undo)
  const isShown = (entry: number): boolean => {
    const from = entry * ENTRY_WORDS
    for (let step = 0; ; step++) {
      restore(live, start)
      stopAt(step)
      if (run(world, call) !== undefined) return false
      const count = Math.abs(words[at.base + Head.UNDO]!)
      if (entry >= count) continue
      const word = list[from]!
      const field = fieldOf(world, word)
      if (!shown.has(field)) shown.set(field, false)
      // The same word may be there twice. Each neighbour in its place is the same as without it.
      const old = list[from + 1]!
      const spare = Array.from({ length: count }, (_, index) => index * ENTRY_WORDS).find((index) => list[index] !== word)
      if (spare === undefined) continue
      for (let index = 0; index < count * ENTRY_WORDS; index += ENTRY_WORDS) {
        if (list[index] === word && list[index + 1] === old) list.copyWithin(index, spare, spare + ENTRY_WORDS)
      }
      const settled = settle(other, files)
      if (apart(world, settled < 0 ? done : untouched).length === 0 && broken(world).length === 0) continue
      shown.set(field, true)
      return true
    }
  }
  let most = 0
  for (let step = 0; ; step++) {
    restore(live, start)
    stopAt(step)
    if (run(world, call) !== undefined) break
    most = Math.max(most, Math.abs(words[at.base + Head.UNDO]!))
  }
  for (let entry = 0; entry < most; entry++) isShown(entry)
}
/** A new name's link in the list for the disk. After an undo the row is free, and whoever takes it sets the link first. */
const HARMLESS = `name ${D.DIRTY}`
if (process.argv[2] === "notes") {
  const shown = new Map<string, boolean>()
  for (const one of CASES) missed(one, shown)
  const unseen = Array.from(shown).filter(([field, isSeen]) => !isSeen && field !== HARMLESS).map(([field]) => field)
  console.log(unseen.length > 0 ? "UNSEEN" : "right", `${shown.size} fields are noted. A stop shows the loss of each`, unseen.length > 0 ? `but ${unseen.join(", ")}` : `but ${HARMLESS}, which does no harm`)
  process.exit(Math.min(unseen.length, 1))
}

let bad = 0
let stops = 0
for (const durable of [false, true]) {
  for (const { name, before, call, result } of CASES) {
    const [world, untouched, done] = [readyFor(before, durable), readyFor(before, durable), readyFor(before, durable)]
    clock.now += LATER
    const { files: { at }, kernel: { memory } } = world
    const got = call(done)
    if (got !== result) { bad++; console.log("WRONG", name, "answers", got, "and not", result) }
    const live = tablesOf(world)
    const start = copyOf(live)
    const other = new Kernel(memory, at, OTHER)
    const files = new Files(bufferOf(memory), at, OTHER + 1)
    other.handles = files
    const seen = { undone: 0, finished: 0, untouched: 0 }
    const wrong: string[] = []
    let step = 0
    for (; ; step++) {
      restore(live, start)
      stopAt(step)
      if (run(world, call) !== undefined) break
      stops++
      const settled = settle(other, files)
      const kind = settled > 0 ? "undone" : settled < 0 ? "finished" : "untouched"
      seen[kind]++
      const [fromBefore, fromAfter] = [apart(world, untouched), apart(world, done)]
      if (fromBefore.length > 0 && fromAfter.length > 0) wrong.push(`step ${step}, ${kind}: ${fromBefore.join("; ")} | ${fromAfter.join("; ")}`)
      if (settled > 0 && fromBefore.length > 0) wrong.push(`step ${step} was undone, but ${fromBefore.join("; ")}`)
      if (settled < 0 && fromAfter.length > 0) wrong.push(`step ${step} was finished, but ${fromAfter.join("; ")}`)
      const isForgotten = fromAfter.length === 0 && diskState(done) === DiskState.AWAKE && diskState(world) !== DiskState.AWAKE
      if (isForgotten) wrong.push(`step ${step}: the change is made, and the disk Worker still sleeps`)
      // The same stop once more, and now the Worker is gone for good: its processes end, and nothing may be left of them.
      restore(live, start)
      stopAt(step)
      run(world, call)
      await other.recover(WORKER)
      wrong.push(...broken(world).map((line) => `step ${step}, after recovery: ${line}`))
      if (other.mutex.holder !== 0) wrong.push(`step ${step}: the lock is still held`)
      // The same stop, but only the call was cut off, as by a full stack. The Worker's next call repairs it.
      restore(live, start)
      stopAt(step)
      run(world, call)
      stopAt(Infinity)
      world.five.close(63)
      wrong.push(...broken(world).map((line) => `step ${step}, after the next call: ${line}`))
      if (world.kernel.proc(world.tasks[0]!.slot, P.State) === 0) wrong.push(`step ${step}: the process is gone`)
    }
    bad += wrong.length
    console.log(wrong.length > 0 ? "WRONG" : "right", durable ? "with a disk," : "", name, `${step} steps`, JSON.stringify(seen), wrong.slice(0, 4).join("\n   "))
  }
}
console.log(`${stops} stops, ${bad} wrong`)
process.exit(bad)
