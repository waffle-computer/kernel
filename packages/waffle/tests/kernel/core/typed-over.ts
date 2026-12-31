/**
 * Somebody pastes more than a terminal has room for, and a Worker is lost while it takes some of the keys: at each of its stores. The
 * page types where there is room before anybody takes back what the lost one had half done. Or it has looked before all that, and
 * waits until somebody tells it of room. Then another program reads all that is left. It has to get each key once, and the rest of the
 * paste must not wait for ever.
 *
 * The terminal shows nothing of what is typed, because its output would tell the page to look again.
 *
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/typed-over.ts`
 */
import { ProgramStarts } from "../program-start.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { setProcessWord, forkChild } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { L, RINGS, Y } from "../../../kernel/tables/terminal.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { Screens } from "../../../kernel/terminals/screen.ts"
import { Typed } from "../../../kernel/terminals/typed.ts"
import { BLOCK_BYTES, G, P, T } from "../../../kernel/tables/layout.ts"
import { TERMINAL_BASE } from "../core.ts"
import { StillWaits } from "../still-waits.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { broken, newWorker, OTHER, stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { Doomed } from "./lost.ts"
import { makeTerminal, openSide, pageSide } from "./page-terminals.ts"
import { bytesOf, made, read, wordAt } from "./programs.ts"
import { chooseCore } from "./version.ts"
import { raw } from "./with-terminals.ts"

const SETTINGS = 320
const WORD_BYTES = 4
/** So many keys are in the kernel when nobody reads. */
const FULL = RINGS.readable + RINGS.raw
/** More of the paste, which waits on the page. */
const REST = 3000
/** The lost one makes room for so many keys. */
const COUNT = 60
const PIECE = 8192
const DIGITS = 5
const MOST_WRONG = 20
/** So many keys a message shows. */
const SOME_KEYS = 20

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)

/** Each key can be told from those that are a ring before or after it. */
const paste = new TextEncoder().encode(
  Array.from({ length: Math.ceil((FULL + REST) / DIGITS) }, (_, i) =>
    String(i).padStart(DIGITS, "0"),
  ).join(""),
)
const hand = new Hand(false)
const { world } = hand
const {
  kernel,
  kernel: { memory, words },
  at,
  tasks,
} = world

/** The page as it is, but it looks only when it is told to. */
class Page {
  private seen = words[G.ScreenWake]!
  private isSooner = false
  private look: (() => void) | undefined
  private readonly typed = new Typed()
  private readonly screen
  constructor(rest: Uint8Array) {
    const watching = {
      watch: (_word: number, look: () => void) => {
        this.look = look
        return () => (this.look = undefined)
      },
      sooner: () => void (this.isSooner = true),
    }
    this.typed.add(rest)
    this.screen = new Screens(
      pageSide(newWorker(memory, at, OTHER, tasks).kernel),
      watching,
    ).attach(terminal, this.typed)
    void this.screen.read()
  }
  get hasAll(): boolean {
    return this.typed.isEmpty
  }
  /** Until nobody tells it to look any more. */
  async settle(): Promise<void> {
    do {
      this.isSooner = false
      this.seen = words[G.ScreenWake]!
      this.look?.()
      // Whoever waits for output goes on.
      await Bun.sleep(0)
    } while (this.isSooner || words[G.ScreenWake] !== this.seen)
  }
  async whenTold(): Promise<void> {
    if (this.isSooner || words[G.ScreenWake] !== this.seen) await this.settle()
  }
  leave(): void {
    this.screen.leave()
  }
}

new ProgramStarts(kernel).beFirst(0)
for (const { slot } of tasks) setProcessWord(kernel, slot, P.Worker, OTHER)
// Once the first process is running, a terminal for the page leaves the console free.
const terminal = makeTerminal(kernel)
if (terminal < 0) throw new Error(`make terminal: ${terminal}`)
const fd = openSide(kernel, hand.task.slot, terminal)
if (fd < 0) throw new Error(`open terminal: ${fd}`)
const row = TERMINAL_BASE + terminal * T.WORDS
for (const [index, word] of new Int32Array(raw(1, 0).buffer).entries())
  wordAt(hand, SETTINGS + index * WORD_BYTES, word)
if (made(hand, "runtime_proc", "tty_ioctl", fd, Ioctl.TCSETS, SETTINGS) !== 0)
  throw new Error("the terminal keeps its settings")
const reader = hand.task
const slot = forkChild(kernel, reader.slot)
if (slot < 0) throw new Error(`fork: ${slot}`)
setProcessWord(kernel, slot, P.Worker, WORKER)
const lost = makeTask(slot, kernel.proc(slot, P.Pid))
tasks.push(lost)

const early = new Page(paste.subarray(0, FULL))
await early.settle()
if (!early.hasAll) throw new Error("the paste doesn't fill the kernel, or is more than that")
early.leave()
words[G.Screens] = 0

const live = tablesOf(world)
const before = copyOf(live)
/** They are no part of the tables, so they go back by themselves. */
const rings = new Uint8Array(memory, kernel.blockAt(words[row + Y.Block]!), BLOCK_BYTES)
const ringsBefore = rings.slice()
const doomed = new Doomed(live, (step) => newWorker(memory, at, WORKER, tasks, step))

const as = (h: Hand, task: Task): Hand => {
  h.world.seat.proc = task
  return h
}
/** The next keys, or none when the program has to wait. */
function keysOf(h: Hand): Uint8Array {
  try {
    const errno = read(h, fd, PIECE)
    if (errno !== 0) throw new Error(`the read of the next one fails with ${errno}`)
    return bytesOf(h)
  } catch (error) {
    if (!(error instanceof StillWaits)) throw error
    error.over()
    return new Uint8Array(0)
  }
}
const some = (keys: Uint8Array, from: number): string =>
  new TextDecoder().decode(keys.subarray(from, from + SOME_KEYS))
const happened = { typedAtOnce: 0, takenBack: 0 }

/** When the page looks for the last time without being told to. */
enum Looks {
  BEFORE = "before the loss",
  THEN = "at the loss",
}
/** What is wrong when the Worker is lost at this step. Nothing at all when its call is over before that. */
async function lostAt(stop: number, looks: Looks): Promise<readonly string[] | undefined> {
  restore(live, before)
  rings.set(ringsBefore)
  const page = new Page(paste.subarray(FULL))
  await page.settle()
  const isLost = doomed.isLostAt(stop, (other) => read(as(hand.with(other), lost), fd, COUNT))
  if (!isLost) {
    page.leave()
    return undefined
  }
  const head = words[row + T.Rules + L.RawHead]
  if (looks === Looks.THEN) await page.settle()
  if (words[row + T.Rules + L.RawHead] !== head) happened.typedAtOnce++
  const judge = newWorker(memory, at, OTHER, tasks)
  const tail = words[row + T.Rules + L.RawTail]
  await judge.kernel.recover(WORKER)
  if (words[row + T.Rules + L.RawTail] !== tail) happened.takenBack++
  await page.whenTold()
  let from = words[row + T.Rules + L.ReadTail]!
  const bad: string[] = []
  const next = as(hand.with(judge), reader)
  for (let keys = keysOf(next); keys.length > 0; keys = keysOf(next)) {
    const wrong = keys.findIndex((key, index) => key !== paste[from + index])
    if (wrong >= 0)
      bad.push(
        `from key ${from + wrong} on it gets ${some(keys, wrong)}, not ${some(paste, from + wrong)}`,
      )
    from += keys.length
    await page.whenTold()
  }
  if (from !== paste.length) bad.push(`it gets ${from} of ${paste.length} keys`)
  if (!page.hasAll) bad.push("the rest of the paste waits on the page")
  page.leave()
  return bad.concat(broken(judge))
}

const wrong: string[] = []
let steps = 0
for (const looks of Object.values(Looks))
  for (let stop = 0; ; stop++) {
    const bad = await lostAt(stop, looks)
    if (!bad) break
    steps++
    wrong.push(...bad.map((text) => `lost at step ${stop}, the page looks ${looks}: ${text}`))
  }
if (steps === 0) wrong.push("the lost one changes nothing")
for (const [what, times] of Object.entries(happened))
  if (times === 0) wrong.push(`it never came to that: ${what}`)
for (const line of wrong.slice(0, MOST_WRONG)) console.log(`WRONG: ${line}`)
console.log(`lost at ${steps} steps, ${JSON.stringify(happened)}, ${wrong.length} wrong`)
process.exit(wrong.length === 0 ? 0 : 1)
