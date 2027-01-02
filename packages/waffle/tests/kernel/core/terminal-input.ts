/**
 * What becomes of typed input that nobody has read, when the output is full, when the mode changes, and when it is thrown away. Each
 * answer is what Linux gives.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/terminal-input.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FdFlag, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { RINGS } from "../../../kernel/tables/terminal.ts"
import {
  defaultTermios,
  Flush,
  Ioctl,
  Lflag,
  PtyFlag,
  TermiosWord,
} from "../../../kernel/tables/termios.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { raw } from "./with-terminals.ts"

/** With its return, a line of 100 bytes. */
const LINE = `${"x".repeat(99)}\n`
const END_OF_FILE = "\x04"
/** The echo of so many lines has room when nobody looks, and that of `MANY` has not. */
const FEW = 300
const MANY = 600
/** A line without its return has room for no more. */
const LONG = 4095
/** What a raw terminal takes, and what waits behind that. */
const FULL = 12_288
const WAITING = 8192
const PIECE = 4096
/** So much can be printed before anybody looks. */
const PRINTS = RINGS.out - RINGS.echo

interface Scene {
  readonly h: Hand
  /** Types, and may look. */
  readonly parent: Program
  readonly reader: Program
  readonly master: number
  readonly slave: number
}
function settings(isLineMode: boolean, echoes: boolean): Uint8Array {
  const words = defaultTermios()
  words[TermiosWord.LFLAG]! &= ~((isLineMode ? 0 : Lflag.ICANON) | (echoes ? 0 : Lflag.ECHO))
  return new Uint8Array(words.buffer)
}
function begin(f: Findings, how: Uint8Array): Scene {
  const h = new Hand(false)
  const [parent, reader] = [new Program(h), new Program(h)]
  const [master, slave] = parent.terminal(PtyFlag.NOCTTY)
  reader.by = childOf(h, h.task, WORKER)
  f.equal("set the terminal", parent.ioctl(slave, Ioctl.TCSETS, how), 0)
  return { h, parent, reader, master, slave }
}

/** Nobody has read the output, and a blocking write of `bytes` waits. Answers how many looks of `PIECE` it takes until the writer wakes up. */
function looksUntilAwake(f: Findings, bytes: number): number {
  const { h, parent: writer, reader: looker, master, slave } = begin(f, raw(1, 0))
  writer.list([BUFFER, PRINTS])
  f.equal("fill the output", writer.write(slave), 0)
  const wake = (): number => h.world.kernel.proc(h.task.slot, P.Wake)
  let looks = 0
  writer.onPark = () => {
    // A write that doesn't fit at once sleeps again.
    if (looks > 0) return void looker.readText(master, PRINTS)
    const before = wake()
    while (wake() === before) {
      if (looks * PIECE >= PRINTS) throw new Asleep("nobody has woken it")
      f.equal("somebody looks", looker.readText(master, PIECE).length, PIECE)
      looks++
    }
  }
  writer.list([BUFFER, bytes])
  f.equal("the write", writer.write(slave), 0)
  f.isWhole(h)
  return looks
}
/** `cat` in a terminal: the parent types a line, and `cat` reads it. */
function lineByLine(f: Findings, echoes: boolean, lines: number): void {
  const { h, parent, reader, master, slave } = begin(f, settings(true, echoes))
  let arrived = 0
  for (let line = 0; line < lines; line++) {
    if (parent.writeText(master, LINE) !== 0) break
    if (reader.readText(slave) !== LINE) break
    arrived++
  }
  f.equal("lines that arrived", arrived, lines)
  f.equal("type the end of the input", parent.writeText(master, END_OF_FILE), 0)
  f.equal("read the end of the input", reader.readText(slave), "")
  f.isWhole(h)
}
/** One `write` of everything. `cat` runs whenever that waits. */
function atOnce(f: Findings, echoes: boolean, lines: number): void {
  const { h, parent, reader, master, slave } = begin(f, settings(true, echoes))
  let arrived = 0
  const cat = (): boolean => {
    const before = arrived
    while (reader.readText(slave) === LINE) arrived++
    return arrived > before
  }
  parent.onPark = () => {
    if (!cat()) throw new Asleep("the parent waits for room, and cat for a line")
  }
  parent.bytes.set(new TextEncoder().encode(LINE.repeat(lines)), BUFFER)
  parent.list([BUFFER, lines * LINE.length])
  f.equal("the write", parent.write(master), 0)
  cat()
  f.equal("lines that arrived", arrived, lines)
  f.isWhole(h)
}
/** Once somebody has looked, what is typed then shows again. */
function showsAgain(f: Findings): void {
  const { h, parent, reader, master, slave } = begin(f, settings(true, true))
  let seen = 0
  const look = (): string => {
    const text = parent.readText(master)
    seen += text.length
    return text
  }
  for (let line = 0; line < MANY; line++) {
    parent.writeText(master, LINE)
    reader.readText(slave)
  }
  while (look() !== "waits") continue
  f.isTrue("less was shown than was typed", seen < MANY * LINE.length)
  f.equal("type once more", parent.writeText(master, "again\n"), 0)
  f.equal("what shows then", parent.readText(master), "again\r\n")
  f.equal("read it", reader.readText(slave), "again\n")
  f.isWhole(h)
}

/** The terminal takes no more of what is printed. The keys go on, and show behind it. */
function showsBehind(f: Findings): void {
  const { h, parent, reader, master, slave } = begin(f, settings(true, true))
  const printed = "x".repeat(PRINTS)
  f.equal("print", reader.writeText(slave, printed), 0)
  f.equal("type", parent.writeText(master, "ab\x7fc\n"), 0)
  f.equal("read it", reader.readText(slave), "ac\n")
  let seen = ""
  for (let part = ""; part !== "waits"; part = parent.readText(master)) seen += part
  f.isTrue("all of it shows, and in its order", seen === `${printed}ab\b \bc\r\n`)
  f.isWhole(h)
}

function type(f: Findings, { parent, master }: Scene, text: string): void {
  for (let at = 0; at < text.length; at += PIECE) {
    const piece = text.slice(at, at + PIECE)
    f.equal(`type at ${at}`, parent.writeText(master, piece), 0)
    f.equal(`typed at ${at}`, parent.moved, piece.length)
  }
}
/** Three whole lines and one without its end wait. Then `more` is typed, and all is read. */
function unread(f: Findings, more: string, turns: boolean): void {
  const scene = begin(f, settings(true, false))
  const { h, parent, reader, slave } = scene
  const typed =
    Array.from("ABC", (letter) => `${letter.repeat(LONG)}\n`).join("") + "D".repeat(LONG)
  type(f, scene, typed)
  if (turns)
    for (const isLineMode of [false, true])
      f.equal("turn", parent.ioctl(slave, Ioctl.TCSETS, settings(isLineMode, false)), 0)
  type(f, scene, more)
  f.isWhole(h)
  type(f, scene, "\n")
  let all = ""
  for (let part = ""; part !== "waits"; part = reader.readText(slave)) all += part
  // Its end is that of the line which began before.
  const isSame = all === `${typed}${more}\n`
  f.isTrue(`all is read as it was typed: ${all.length} bytes, from ${all.slice(0, 1)} on`, isSame)
  f.isWhole(h)
}

type Side = "master" | "slave"
/** Both sides have something to read. Then one of them throws `what` away. */
function flushed(f: Findings, side: Side, what: Flush): string {
  const scene = begin(f, raw(1, 0))
  const { h, parent, reader, master, slave } = scene
  f.equal("type", parent.writeText(master, "in"), 0)
  f.equal("print", reader.writeText(slave, "out"), 0)
  f.equal("flush", parent.ioctl(scene[side], Ioctl.TCFLSH, what), 0)
  f.isWhole(h)
  return `${reader.readText(slave)}, ${parent.readText(master)}`
}
/** So many bytes stay of more input than the terminal takes. */
function leftOfFull(f: Findings, what: Flush): number {
  const scene = begin(f, raw(1, 0))
  const { h, parent, reader, master, slave } = scene
  type(f, scene, "k".repeat(FULL + WAITING))
  h.world.by.setFlags(h.task, master, FdFlag.NONBLOCK)
  f.isTrue("there is no room for another key", parent.writeText(master, "k") !== 0)
  f.equal("flush", parent.ioctl(master, Ioctl.TCFLSH, what), 0)
  f.isWhole(h)
  let left = 0
  for (let part = ""; part !== "waits"; part = reader.readText(slave)) left += part.length
  // What is typed after that arrives, and in its order.
  type(f, scene, "next")
  f.equal("typed after that", reader.readText(slave), "next")
  f.isWhole(h)
  return left
}
/** A program in the background of its own terminal holds the master too. */
function inBackground(f: Findings): Scene {
  const h = new Hand(false)
  const [parent, reader] = [new Program(h), new Program(h)]
  const [master, slave] = parent.terminal(0)
  reader.by = childOf(h, h.task, WORKER)
  f.equal("a group of its own", h.world.by.call(reader.by, "setpgid", 0, 0), 0)
  h.world.by.setSignal(reader.by, Signal.TTOU, SignalMode.HANDLE)
  return { h, parent, reader, master, slave }
}
const asksToStop = ({ h: { world }, reader }: Scene): boolean => {
  const { slot } = reader.by!
  const waiting = world.kernel.proc(slot, P.Pending) | world.kernel.proc(slot, P.Shared)
  return ((waiting >>> Signal.TTOU) & 1) === 1
}

const cases: Readonly<Record<string, Case>> = {
  "a write goes on once all of it has room, and a long one once there is room for a good part"(f) {
    for (const [bytes, looks] of [
      [PIECE, 1],
      [PIECE * 2, 2],
      [PIECE * 4, 4],
      [PIECE * 8, 4],
    ] as const)
      f.equal(`looks until a write of ${bytes} bytes wakes up`, looksUntilAwake(f, bytes), looks)
  },
  "a few lines, one by one, with echo": (f) => lineByLine(f, true, FEW),
  "many lines, one by one, without echo": (f) => lineByLine(f, false, MANY),
  "many lines, one by one, with echo that nobody looks at": (f) => lineByLine(f, true, MANY),
  "a few lines at once, with echo": (f) => atOnce(f, true, FEW),
  "many lines at once, without echo": (f) => atOnce(f, false, MANY),
  "many lines at once, with echo that nobody looks at": (f) => atOnce(f, true, MANY),
  "keys show again once somebody has looked": showsAgain,
  "keys show behind output that fills the terminal": showsBehind,
  "a full terminal": (f) => unread(f, "", false),
  "a full terminal whose mode turns, and one more key": (f) => unread(f, "X", true),
  "a full terminal whose mode turns, and more keys": (f) => unread(f, "XY".repeat(100), true),
  "the program throws away what was typed": (f) =>
    f.equal("left", flushed(f, "slave", Flush.INPUT), "waits, out"),
  "whoever types throws away what was printed": (f) =>
    f.equal("left", flushed(f, "master", Flush.INPUT), "in, waits"),
  "whoever types can't take back what the terminal has": (f) =>
    f.equal("left", flushed(f, "master", Flush.OUTPUT), "in, out"),
  "whoever types throws both away": (f) =>
    f.equal("left", flushed(f, "master", Flush.BOTH), "in, waits"),
  "keys that wait for room stay when what was printed is thrown away": (f) =>
    f.equal("left", leftOfFull(f, Flush.INPUT), FULL + WAITING),
  "whoever types takes back the keys that wait for room": (f) => {
    f.equal("left", leftOfFull(f, Flush.OUTPUT), FULL)
    f.equal("left after both", leftOfFull(f, Flush.BOTH), FULL)
  },
  "the master is told of a flush that there is not"(f) {
    const { parent, master } = begin(f, raw(1, 0))
    f.equal("flush", parent.ioctl(master, Ioctl.TCFLSH, Flush.BOTH + 1), -Errno.INVAL)
  },
  "in the background, only the program's side and new settings wait"(f) {
    for (const [request, argument] of [
      [Ioctl.TCFLSH, Flush.INPUT],
      [Ioctl.TCSBRK, 1],
    ] as const) {
      const scene = inBackground(f)
      const name = Ioctl[request]
      f.equal(`${name} by the master`, scene.reader.ioctl(scene.master, request, argument), 0)
      f.isTrue(`${name} by the master asks nobody to stop`, !asksToStop(scene))
      scene.reader.ioctl(scene.slave, request, argument)
      f.isTrue(`${name} by the other side does`, asksToStop(scene))
    }
    const scene = inBackground(f)
    scene.reader.ioctl(scene.master, Ioctl.TCSETS, raw(1, 0))
    f.isTrue("TCSETS by the master does", asksToStop(scene))
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
