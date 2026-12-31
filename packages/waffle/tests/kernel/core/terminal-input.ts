/**
 * What becomes of typed input that nobody has read, when the output is full. Each answer is what Linux gives.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/terminal-input.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { defaultTermios, Ioctl, Lflag, PtyFlag, TermiosWord } from "../../../kernel/tables/termios.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"

/** With its return, a line of 100 bytes. */
const LINE = `${"x".repeat(99)}\n`
const END_OF_FILE = "\x04"
/** The echo of so many lines has room when nobody looks, and that of `MANY` has not. */
const FEW = 300
const MANY = 600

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

const cases: Readonly<Record<string, Case>> = {
  "a few lines, one by one, with echo": (f) => lineByLine(f, true, FEW),
  "many lines, one by one, without echo": (f) => lineByLine(f, false, MANY),
  "many lines, one by one, with echo that nobody looks at": (f) => lineByLine(f, true, MANY),
  "a few lines at once, with echo": (f) => atOnce(f, true, FEW),
  "many lines at once, without echo": (f) => atOnce(f, false, MANY),
  "many lines at once, with echo that nobody looks at": (f) => atOnce(f, true, MANY),
  "keys show again once somebody has looked": showsAgain,
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
