/**
 * The page ends a program while its only thread is in the middle of a look without the lock, at every load of that look. The files of
 * that process close meanwhile, and their rows are free. No look may take that for a broken table, which would end everybody.
 *
 * Then the word that says what the file is becomes wrong at each of these places instead, and stays so. The call still answers what it
 * would have, or it says which row is broken. It may not begin anew for ever, or give another answer. Only the build that stops at
 * loads: `LAB_CORE=rust-loads bun packages/waffle/tests/kernel/core/closed-in-a-look.ts`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Whence } from "../../../kernel/abi/wire.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { PLACES } from "../../../tooling/kernel-numbers.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { F, FILE_BASE, G } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { newWorker, OTHER, stopClock, WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { coreNamed } from "./builds.ts"
import { EventProgram } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { BUFFER, OUT } from "./program.ts"
import { RESULT } from "./socket-steps.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"

class Endless extends Error {}
const BYTES = 100
function withBytes(p: EventProgram): EventProgram {
  p.list([BUFFER, BYTES])
  return p
}
type Look = (p: EventProgram, fd: number) => unknown
/** Each of them begins without the lock when no other thread is there. */
const LOOKS: Readonly<Record<string, Look>> = {
  fdstat: (p, fd) => p.fdstat(fd),
  fstat: (p, fd) => p.fstat(fd),
  lseek: (p, fd) => p.seek(fd, 0, Whence.END),
  fsync: (p, fd) => p.sync(fd),
  read: (p, fd) => withBytes(p).read(fd),
  pread: (p, fd) => withBytes(p).readAt(fd, 0),
  write: (p, fd) => withBytes(p).write(fd),
  pwrite: (p, fd) => withBytes(p).writeAt(fd, 0),
  "read of nothing": (p, fd) => p.read(fd),
  "write of nothing": (p, fd) => p.write(fd),
  "a path from where it works": (p) => p.stat("open/a"),
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
const h = new Hand(false)
const { world } = h
const { at, tasks, words } = world
const { memory } = world.kernel
makeFifo(world)
h.addProc()
world.root.device("/dev/zero", Device.ZERO)
const made = new WatchProgram(h)
/** The first of the two descriptors that a call has told. */
function firstOf(errno: number | undefined, at: number): number {
  if (errno !== 0) throw new Error(`two descriptors: ${errno}`)
  return made.view.getUint32(at, true)
}
const FILES: Readonly<Record<string, number>> = {
  "a file": h.open("/open/a", { write: true }),
  "a directory": h.open("/open"),
  "a FIFO": h.open(FIFO, { write: true }),
  "an eventfd": made.eventfd(1) ?? -1,
  "a timer": made.timerfd(0) ?? -1,
  "a signalfd": made.signalfd(-1, 1n) ?? -1,
  "an inotify": made.inotify() ?? -1,
  "a pipe": firstOf(made.pipe(), OUT),
  "a socket": firstOf(made.net("socketpair", Domain.UNIX, SocketType.STREAM, 0, RESULT), RESULT),
  "a terminal": made.terminal(PtyFlag.NOCTTY)[1]!,
  "a device": h.open("/dev/zero", { write: true }),
  "a file of /proc": h.open("/proc/self/comm"),
}

const live = tablesOf(world)
const start = copyOf(live)
const wrong: string[] = []
let ended = 0

interface Looked {
  readonly steps: number
  readonly answer: unknown
}
/** The look, with `atStep` before each of its loads and stores. */
function look(name: string, fd: number, atStep: (step: number) => void): Looked {
  restore(live, start)
  let step = 0
  let isOn = false
  const reader = newWorker(memory, at, WORKER, tasks, () => void (isOn && atStep(step++)))
  const program = new EventProgram(h.with(reader))
  isOn = true
  try {
    const answer = LOOKS[name]!(program, fd)
    return { steps: step, answer }
  } finally {
    isOn = false
  }
}
function endAt(name: string, what: string, fd: number, when: number): void {
  const ender = newWorker(memory, at, OTHER, tasks)
  try {
    look(name, fd, (step) => {
      if (step !== when || words[at.base + Head.LOCK] !== 0) return
      ender.kernel.core!.condemn(WORKER)
      ended++
    })
  } catch (error) {
    // A process that is over gets no answer. Only a trap means that something was taken for broken.
    if (error instanceof WebAssembly.RuntimeError)
      wrong.push(`${name} of ${what}, ended at step ${when}: ${error}`)
  }
  if (words[G.Broken] !== 0)
    wrong.push(`${name} of ${what}, step ${when}: place ${words[G.Broken]}`)
}
/** The first word of a row that means nothing. */
const NO_KIND = -1
/** No call on one of these files takes nearly as many. */
const MOST_STEPS = 5_000
const BROKEN_KIND = PLACES.InvalidOpenFileKind
let spoilt = 0
let told = 0
function spoilAt(name: string, what: string, fd: number, when: number, right: unknown): void {
  const kind = FILE_BASE + world.kernel.file(h.task.slot, fd) * F.WORDS + F.Kind
  const row = (kind - F.Kind - FILE_BASE) / F.WORDS
  spoilt++
  try {
    const { answer } = look(name, fd, (step) => {
      if (step === when) words[kind] = NO_KIND
      if (step > MOST_STEPS) throw new Endless()
    })
    if (answer !== right)
      wrong.push(`${name} of ${what}, no kind from step ${when}: ${answer} for ${right}`)
  } catch (error) {
    const isTold = words[G.Broken] === ((row << BrokenWord.PLACE_BITS) | BROKEN_KIND)
    if (error instanceof WebAssembly.RuntimeError && isTold) return void told++
    wrong.push(`${name} of ${what}, no kind from step ${when}: ${error}, ${words[G.Broken]}`)
  }
}
for (const name of Object.keys(LOOKS))
  for (const [what, fd] of Object.entries(FILES)) {
    if (fd < 0) throw new Error(`open of ${what}: ${fd}`)
    const { steps, answer } = look(name, fd, () => {})
    if (steps === 0) throw new Error(`${name} never stopped`)
    for (let when = 0; when < steps; when++) endAt(name, what, fd, when)
    if (name.startsWith("a path")) continue
    for (let when = 0; when < steps; when++) spoilAt(name, what, fd, when, answer)
  }
for (const line of wrong.slice(0, 25)) console.log(`WRONG: ${line.slice(0, 300)}`)
console.log(
  `ended in ${ended} looks, no kind in ${spoilt} and ${told} of them said so, ${wrong.length} wrong`,
)
process.exit(wrong.length === 0 && ended > 0 && told > 0 ? 0 : 1)
