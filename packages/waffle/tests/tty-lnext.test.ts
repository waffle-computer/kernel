import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TTY_MAX_CANON_LINE,
  TTY_OUTPUT_CAP,
  TtyFlushSelector,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"

const enc = new TextEncoder()
const quote = "\x16"
const { ICANON, IEXTEN, ECHO, ECHOCTL } = TermiosLFlag
const { TCIFLUSH, TCOFLUSH, TCIOFLUSH } = TtyFlushSelector

function data(text: string): TtyReadOutcome {
  return { kind: "data", bytes: enc.encode(text), signals: [] }
}

test("a split quoted newline stays in the edit until a real terminator", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("A" + quote))
  expect(d.readMaster(16)).toEqual(data("A^\b"))
  d.writeMaster(enc.encode("\n"))
  expect(d.readMaster(16)).toEqual(data("^J"))
  expect(d.slaveReadiness()).toMatchObject({ readable: false, nbytes: 0 })
  expect(d.readSlave(16)).toEqual({ kind: "would-block" })
  d.writeMaster(enc.encode("B\nC\x04"))
  expect(d.fionreadBytes).toBe(5)
  expect(d.readSlave(2)).toEqual(data("A\n"))
  expect(d.slaveReadiness()).toMatchObject({ readable: true, nbytes: 3 })
  expect(d.readSlave(16)).toEqual(data("B\n"))
  expect(d.readSlave(16)).toEqual(data("C"))
})

test("one literal byte bypasses signals, editing, CR translation, EOF and EOL", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VEOL] = 0x3b
  t.iflag |= TermiosIFlag.IGNCR
  d.setTermiosNow(t)
  const bytes = "\x03\x1c\x1a\x7f\x15\x04;\r\0" + quote
  for (const b of bytes) {
    expect(d.writeMaster(enc.encode(quote + b)).signals).toEqual([])
  }
  expect(d.slaveReadiness().readable).toBe(false)
  expect(d.writeMaster(enc.encode("\n")).signals).toEqual([])
  expect(d.readSlave(32)).toEqual(data(bytes + "\n"))
  expect(d.writeMaster(enc.encode("\x03")).signals).toEqual([Signal.SIGINT])
})

test("stripping applies to the configured marker and the quoted byte before mapping", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VLNEXT] = 0x23
  t.iflag |= TermiosIFlag.ISTRIP | TermiosIFlag.INLCR
  d.setTermiosNow(t)
  d.writeMaster(Uint8Array.of(0xa3, 0x8a, 0x42, 0x0d))
  expect(d.readSlave(16)).toEqual(data("\nB\n"))
})

test.each([
  { slot: POSIX_VDISABLE, clear: 0, input: "\0" + quote },
  { slot: 0x23, clear: 0, input: quote },
  { slot: 0x16, clear: IEXTEN, input: quote },
  { slot: 0x16, clear: ICANON, input: quote },
])("inactive marker remains ordinary input %#", ({ slot, clear, input }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VLNEXT] = slot
  t.lflag &= ~clear
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(input + "\n"))
  expect(d.readSlave(16)).toEqual(data(input + "\n"))
})

test.each([
  { selector: TCIFLUSH, prefix: "" },
  { selector: TCIOFLUSH, prefix: "" },
  { selector: TCOFLUSH, prefix: "A" },
])("Linux preserves an accepted quote across flush $selector", ({ selector, prefix }) => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("A" + quote))
  d.flush(selector)
  d.writeMaster(enc.encode("\nB\n"))
  expect(d.readSlave(16)).toEqual(data(prefix + "\nB\n"))
})

test("a committed quote survives disabling the key and uses current echo flags", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode(quote))
  expect(d.readMaster(16)).toEqual(data("^\b"))
  const t = d.getTermios()
  t.lflag &= ~(IEXTEN | ECHOCTL)
  t.cc[TermiosCC.VLNEXT] = POSIX_VDISABLE
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("\nB\n"))
  expect(d.readSlave(16)).toEqual(data("\nB\n"))
  expect(d.readMaster(16)).toEqual(data("\r\nB\r\n"))
})

test("leaving canonical mode cancels a pending quote", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("A" + quote))
  const t = d.getTermios()
  d.setTermiosNow({ ...t, lflag: t.lflag & ~ICANON })
  expect(d.readSlave(16)).toEqual(data("A"))
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("\nB\n"))
  expect(d.readSlave(16)).toEqual(data("\n"))
  expect(d.readSlave(16)).toEqual(data("B\n"))
})

test("the quote marker and quoted LF each wait for a full echo before committing", () => {
  const d = new TtyDiscipline()
  expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x78))).toBe(TTY_OUTPUT_CAP)
  d.writeMaster(enc.encode(quote + "\n\x04"))
  for (const pending of [3, 3, 2, 2]) {
    expect(d.masterIngress.size).toBe(pending)
    expect(d.slaveReadiness().readable).toBe(false)
    expect(d.readMaster(1)).toEqual(data("x"))
  }
  expect(d.masterIngress.size).toBe(0)
  expect(d.readSlave(16)).toEqual(data("\n"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 4) + "^\b^J"))
})

test("a blocked marker has no effect if discarded before commit", () => {
  const d = new TtyDiscipline()
  d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP - 1))
  d.writeMaster(enc.encode(quote))
  expect(d.masterIngress.size).toBe(1)
  d.flush(TCIOFLUSH)
  d.writeMaster(enc.encode("\n"))
  expect(d.readSlave(16)).toEqual(data("\n"))
})

test("quoted LF erases as two displayed columns", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("A" + quote + "\n\x7fB\n"))
  expect(d.readMaster(32)).toEqual(data("A^\b^J\b \b\b \bB\r\n"))
  expect(d.readSlave(16)).toEqual(data("AB\n"))
})

test("quoted LF contributes its two displayed columns before a tab", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("A" + quote + "\n\t\x7fB\n"))
  expect(d.readMaster(32)).toEqual(data("A^\b^J\t" + "\b".repeat(5) + "B\r\n"))
  expect(d.readSlave(16)).toEqual(data("A\nB\n"))
})

test("a cleared pair does not carry a quote into the next edit", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode(quote))
  d.clearAll()
  d.writeMaster(enc.encode("\n"))
  expect(d.readSlave(16)).toEqual(data("\n"))
})

test("the existing line cap drops a quoted byte and releases the following terminator", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag &= ~ECHO
  d.setTermiosNow(t)
  const prefix = "a".repeat(TTY_MAX_CANON_LINE - 1)
  d.writeMaster(enc.encode(prefix + quote + "\n\n"))
  expect(d.readSlave(TTY_MAX_CANON_LINE)).toEqual(data(prefix + "\n"))
  expect(d.slaveReadiness().readable).toBe(false)
})

test.each([
  { slot: TermiosCC.VINTR, signals: [Signal.SIGINT], line: "\n" },
  { slot: TermiosCC.VQUIT, signals: [Signal.SIGQUIT], line: "\n" },
  { slot: TermiosCC.VSUSP, signals: [Signal.SIGTSTP], line: "\n" },
  { slot: TermiosCC.VERASE, signals: [], line: "\n" },
  { slot: TermiosCC.VKILL, signals: [], line: "\n" },
  { slot: TermiosCC.VEOF, signals: [], line: "A\nB\n" },
  { slot: TermiosCC.VEOL, signals: [], line: "A\nB\n" },
])("VLNEXT shares a key with control slot $slot", ({ slot, signals, line }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag &= ~ECHO
  t.cc[slot] = t.cc[TermiosCC.VLNEXT]!
  d.setTermiosNow(t)
  expect(d.writeMaster(enc.encode("A" + quote + "\nB\n")).signals).toEqual(signals)
  expect(d.readSlave(16)).toEqual(data(line))
})

test("closing the master with an accepted quote leaves no readable quote byte", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode(quote))
  expect(d.readMaster(2)).toEqual(data("^\b"))
  d.onMasterClose()
  expect(d.writeMaster(enc.encode("\n")).consumed).toBe(0)
  expect(d.slaveReadiness()).toMatchObject({ hangup: true, nbytes: 0 })
  expect(d.readSlave(16)).toEqual(data(""))
})
