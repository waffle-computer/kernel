/**
 * A Worker ends in the middle of making a file. While another one takes the change back, a third one asks for the names. What it
 * was told must be as before the change, also afterwards. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/readers.ts`.
 * With `LAB_CORE=typescript` TypeScript makes the change. Each time it is taken back in Rust, and once more in TypeScript,
 * because the Worker that comes next may have either.
 */
import { beforeStores } from "./between-stores.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { addressesOf, newTables } from "../../../kernel/core/tables.ts"
import { FOLLOW, Head, InodeField as I, STAT_BYTES } from "../core.ts"
import {
  answering,
  AT_CWD,
  broken,
  clock,
  copyOf,
  newWorker,
  OTHER,
  restore,
  stopClock,
  type Tables,
  tablesOf,
  WORKER,
  type World,
} from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { transparent } from "./sim.ts"
import { chooseCore, memories } from "./version.ts"

const [ROOT, OWNER] = [0, 1]
const TAKER = OTHER + 1
const [PATH_AT, OUT_AT] = [1024, 8192]
const PATHS = ["/open", "/open/fresh"]
const THEN = 1_700_000_000_000
class Stopped extends Error {}
const nothing = (): void => {}
const chosen = coreNamed(process.env.LAB_CORE)

stopClock()
await chooseCore(chosen, coreFile)
if (chosen !== Core.CHECKED) {
  // The module for the repair needs a memory of Wasm.
  answering.tables = (at) => {
    const tables = newTables(at)
    memories.set(tables.buffer as never, tables)
    return tables.buffer as never
  }
}
const paused = await WebAssembly.compile(await coreFile("checked/checks.wasm"))
/** Takes the lock over and the change back. Answers how many words that were. `before` runs before each store. */
type TakeOver = (world: World, before: () => void) => number
const inRust: TakeOver = ({ kernel: { memory }, at }, before) => {
  const tables = memories.get(memory)!
  const { exports } = new WebAssembly.Instance(paused, {
    kernel: { memory: tables },
    at: addressesOf(tables, at),
    host: { now: () => clock.now, woken: nothing, ring: nothing, notes: nothing, spend: nothing },
    sim: { ...transparent(tables, before) },
  })
  const { take_over: take } = exports as unknown as {
    take_over(worker: number, gone: number): number
  }
  return take(TAKER, WORKER)
}
const inTypeScript: TakeOver = ({ kernel: { memory }, at, tasks }, before) => {
  const { files } = newWorker(memory, at, TAKER, tasks)
  if (!files.lock.takeOver(WORKER + 1)) return 0
  const undone = beforeStores(before, () => files.mend())
  files.lock.drop()
  return undone
}
/** What a Worker is told about the paths. */
function view({ five, guest, seat, tasks }: World): string {
  seat.proc = tasks[OWNER]!
  const said = PATHS.map((path) => {
    guest.bytes.set(new TextEncoder().encode(path), PATH_AT)
    const errno = five.stat(AT_CWD, FOLLOW, PATH_AT, path.length, OUT_AT, STAT_BYTES)
    return errno === 0
      ? `${path}: ${guest.bytes.slice(OUT_AT, OUT_AT + STAT_BYTES).join()}`
      : `${path}: errno ${errno}`
  })
  return said.join("\n")
}
/** Readers may go on. Otherwise one would wait for whoever has the lock, and that is us. */
function isOpen({ words, at }: World): boolean {
  if (((words[at.base + Head.NAMES]! | words[at.base + Head.MOVED]!) & 1) !== 0) return false
  for (let row = at.inode; row + I.WORDS <= at.dentry; row += I.WORDS)
    if ((words[at.base + row + I.SEQ]! & 1) !== 0) return false
  return true
}

clock.now = THEN
const hand = new Hand(false)
const {
  kernel: { memory },
  at,
  tasks,
} = hand.world
hand.as(ROOT)
const live = tablesOf(hand.world)
const before = copyOf(live)
clock.now = THEN + 1_000_000_001
let left = Infinity
let relic: Tables | undefined
const step = (): void => {
  if (left-- > 0) return
  relic ??= copyOf(live)
  throw new Stopped()
}
const wrong: string[] = []

interface Result {
  stops: number
  undone: number
  looks: number
}

/** Makes the file up to the step `stop`. Answers false when it was made. */
function isStoppedAt(stop: number, doomed: World): boolean {
  left = stop
  try {
    hand.with(doomed).as(OWNER).open("fresh", { flags: Open.CREAT, write: true })
    return false
  } catch (error) {
    if (!(error instanceof Stopped)) throw error
    live.kernel.set(relic!.kernel)
    live.store.set(relic!.store)
    return true
  } finally {
    left = Infinity
  }
}
/** Answers false when there is no such step. */
function tryStop(stop: number, takeOver: TakeOver, result: Result): boolean {
  restore(live, before)
  relic = undefined
  const doomed = newWorker(memory, at, WORKER, tasks, step)
  const reader = newWorker(memory, at, OTHER, tasks)
  const old = view(reader)
  if (!isStoppedAt(stop, doomed)) return false
  result.stops++
  if (reader.files.lock.holder !== WORKER + 1) return true
  let torn = 0
  const count = takeOver(reader, () => {
    if (!isOpen(reader)) return
    result.looks++
    if (view(reader) !== old) torn++
  })
  if (count <= 0) return true
  result.undone++
  if (torn > 0) wrong.push(`step ${stop}: ${torn} looks during the repair saw the change`)
  if (view(newWorker(memory, at, TAKER + 1, tasks)) !== old)
    wrong.push(`step ${stop}: a new Worker sees the change`)
  if (view(reader) !== old)
    wrong.push(`step ${stop}: long after the repair the reader is still told the new name`)
  const parts = broken(reader)
  if (parts.length > 0) wrong.push(`step ${stop}: broken: ${parts.slice(0, 3).join()}`)
  return true
}
for (const [name, takeOver] of [
  ["Rust", inRust],
  ["TypeScript", inTypeScript],
] as const) {
  const result: Result = { stops: 0, undone: 0, looks: 0 }
  for (let stop = 0; tryStop(stop, takeOver, result); stop++);
  if (result.undone === 0 || result.looks === 0)
    wrong.push(`nobody looked while ${name} took a change back`)
  console.log(`${chosen}, taken back in ${name}: ${JSON.stringify(result)}, ${wrong.length} wrong`)
}
for (const line of wrong.slice(0, 10)) console.log(`WRONG: ${line}`)
process.exit(wrong.length === 0 ? 0 : 1)
