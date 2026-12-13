import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MAX_CANON_LINE,
  TTY_OUTPUT_CAP,
  TTY_READABLE_CAP,
  TtyFlushSelector,
} from "../proc/tty/table.js"

const enc = new TextEncoder()
const reprint = "\x12"
const quote = "\x16"
const eof = "\x04"
const { ECHO, ECHOCTL, ICANON, IEXTEN } = TermiosLFlag

function data(text: string): TtyReadOutcome {
  return { kind: "data", signals: [], bytes: enc.encode(text) }
}

test("reprint uses only the current edit and leaves prior records and readiness intact", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("p\nxy" + eof + "abx\x7f"))
  d.readMaster(64)
  expect(d.readSlave(1)).toEqual(data("p"))
  d.writeMaster(enc.encode(reprint.repeat(2)))
  expect(d.readMaster(64)).toEqual(data("^R\r\nab".repeat(2)))
  expect(d.fionreadBytes).toBe(3)
  expect(d.readSlave(32)).toEqual(data("\n"))
  expect(d.readSlave(32)).toEqual(data("xy"))
  expect(d.slaveReadiness().readable).toBe(false)
  d.writeMaster(enc.encode("Z\n" + reprint + "q\n"))
  expect(d.readMaster(64)).toEqual(data("Z\r\n^R\r\nq\r\n"))
  expect(d.readSlave(32)).toEqual(data("abZ\n"))
  expect(d.readSlave(32)).toEqual(data("q\n"))
})

test.each([
  { slot: 0x23, clear: 0, input: "#", kept: "", echo: "#\r\na" },
  { slot: 0x23, clear: 0, input: reprint, kept: reprint, echo: "^R" },
  { slot: POSIX_VDISABLE, clear: 0, input: "\0", kept: "\0", echo: "^@" },
  { slot: 0x12, clear: ECHO, input: reprint, kept: reprint, echo: "" },
  { slot: 0x12, clear: ECHOCTL, input: reprint, kept: "", echo: reprint + "\r\na" },
  { slot: 0x12, clear: IEXTEN, input: reprint, kept: reprint, echo: "^R" },
  { slot: 0x12, clear: ICANON, input: reprint, kept: reprint, echo: "^R" },
])(
  "configured reprint with inactive and literal controls %#",
  ({ slot, clear, input, kept, echo }) => {
    const d = new TtyDiscipline()
    const t = d.getTermios()
    t.cc[TermiosCC.VREPRINT] = slot
    t.lflag &= ~clear
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("a"))
    d.readMaster(1)
    d.writeMaster(enc.encode(input))
    if (echo) expect(d.readMaster(32)).toEqual(data(echo))
    else expect(d.pendingOutputBytes).toBe(0)
    d.writeMaster(enc.encode("Z\n"))
    expect(d.readSlave(32)).toEqual(data("a" + kept + "Z\n"))
  },
)

test("reprinting quoted controls echoes data without executing the controls again", () => {
  const d = new TtyDiscipline()
  const edit = "é\t" + quote + reprint + quote + "\n" + quote + "\x03"
  d.writeMaster(enc.encode(edit))
  d.readMaster(64)
  expect(d.writeMaster(enc.encode(reprint + eof)).signals).toEqual([])
  expect(d.readMaster(64)).toEqual(data("^R\r\né\t^R^J^C"))
  expect(d.readSlave(64)).toEqual(data("é\t" + reprint + "\n\x03"))
})

test.each([
  { other: TermiosCC.VERASE, record: "A b\x7fZ\n" },
  { other: TermiosCC.VKILL, record: "Z\n" },
  { other: TermiosCC.VWERASE, record: "AZ\n" },
  { other: TermiosCC.VLNEXT, record: "A bc\x7fZ\n" },
  { other: TermiosCC.VEOF, record: "A bZ\n" },
  { other: TermiosCC.VEOL, record: "A bZ\n" },
])("reprint shares a key with slot $other", ({ other, record }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[other] = t.cc[TermiosCC.VREPRINT]!
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("A bc" + reprint + "\x7fZ\n"))
  expect(d.readSlave(32)).toEqual(data(record))
})

function fillOutput(d: TtyDiscipline, free = 0): void {
  const fill = TTY_OUTPUT_CAP - free
  expect(d.writeSlave(new Uint8Array(fill).fill(0x78))).toBe(fill)
}

test.each([
  { caret: true, echo: "^R\r\na^M^M^J^A" },
  { caret: false, echo: reprint + "\r\na\r\r\n\x01" },
])(
  "no prefix escapes before the exact reprint fits with ONOCR, caret=$caret",
  ({ caret, echo }) => {
    const d = new TtyDiscipline()
    const t = d.getTermios()
    t.oflag |= TermiosOFlag.ONOCR
    if (!caret) t.lflag &= ~ECHOCTL
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("a" + quote + "\r" + quote + "\r" + quote + "\n\x01"))
    d.readMaster(64)
    fillOutput(d)
    d.writeMaster(enc.encode(reprint + eof))
    for (let free = 0; free < echo.length; free++) {
      expect(d.masterIngress.size).toBe(2)
      expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - free)
      expect(d.readSlave(32)).toEqual({ kind: "would-block" })
      expect(d.readMaster(1)).toEqual(data("x"))
    }
    expect(d.readSlave(32)).toEqual(data("a\r\r\n\x01"))
    expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
      data("x".repeat(TTY_OUTPUT_CAP - echo.length) + echo),
    )
  },
)

test("a blocked reprint is still input on a raw switch", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("ab"))
  d.readMaster(2)
  fillOutput(d, 5)
  d.writeMaster(enc.encode(reprint + "Z"))
  const t = d.getTermios()
  t.lflag &= ~(ICANON | ECHO)
  d.setTermiosNow(t)
  expect(d.readSlave(32)).toEqual(data("ab" + reprint + "Z"))
  expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - 5)
})

test("a pending reprint uses the new echo settings when output is flushed", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("a\x01"))
  d.readMaster(3)
  fillOutput(d)
  d.writeMaster(enc.encode(reprint + eof))
  const t = d.getTermios()
  t.lflag &= ~ECHOCTL
  t.oflag &= ~TermiosOFlag.OPOST
  d.setTermiosNow(t)
  d.flush(TtyFlushSelector.TCOFLUSH)
  expect(d.readMaster(32)).toEqual(data(reprint + "\na\x01"))
  expect(d.readSlave(32)).toEqual(data("a\x01"))
})

test("maximum caret reprints drain in order within the output ring", () => {
  const d = new TtyDiscipline()
  const line = "\x01".repeat(TTY_MAX_CANON_LINE - 1)
  const echo = data("^R\r\n" + "^A".repeat(line.length))
  const count = 128
  d.writeMaster(enc.encode(line))
  d.readMaster(TTY_OUTPUT_CAP)
  expect(d.writeMaster(enc.encode(reprint.repeat(count) + eof)).consumed).toBe(count + 1)
  expect(d.masterIngress.size).toBeGreaterThan(0)
  for (let i = 0; i < count; i++) {
    expect(d.pendingOutputBytes).toBeLessThanOrEqual(TTY_OUTPUT_CAP)
    expect(d.readMaster(4 + 2 * line.length)).toEqual(echo)
  }
  expect(d.masterIngress.size).toBe(0)
  expect(d.pendingOutputBytes).toBe(0)
  expect(d.readSlave(TTY_MAX_CANON_LINE)).toEqual(data(line))
})

test("an abandoned redraw restores the cursor and the prompt column for tab erase", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.oflag |= TermiosOFlag.ONOCR
  d.setTermiosNow(t)
  d.writeSlave(enc.encode("p"))
  d.writeMaster(enc.encode("a\t"))
  d.readMaster(3)
  fillOutput(d, 4)
  d.writeMaster(enc.encode(reprint + eof))
  // The marker and CRLF fit, but not the edit. The cursor is still off the margin.
  expect(d.neededSlaveWriteSpace(0x0d)).toBe(1)
  t.cc[TermiosCC.VERASE] = t.cc[TermiosCC.VREPRINT]!
  d.setTermiosNow(t)
  expect(d.readMaster(2)).toEqual(data("xx"))
  expect(d.readSlave(8)).toEqual(data("a"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
    data("x".repeat(TTY_OUTPUT_CAP - 6) + "\b".repeat(6)),
  )
})

test.each([
  { key: reprint, input: "a", output: "a^R\na", cr: "\r!" },
  { key: "#", input: "a", output: "a#\na", cr: "!" },
  { key: "#", input: "\x01", output: "^A#\n^A", cr: "\r!" },
])("caret columns survive an OPOST switch %#", ({ key, input, output, cr }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.oflag = 0
  t.cc[TermiosCC.VREPRINT] = key.charCodeAt(0)
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(input + key + eof))
  expect(d.readSlave(32)).toEqual(data(input))
  expect(d.readMaster(32)).toEqual(data(output))
  t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR
  d.setTermiosNow(t)
  d.writeSlave(enc.encode("\r!"))
  expect(d.readMaster(2)).toEqual(data(cr))
})

test("each redraw of a maximum suppressed edit produces one LF and keeps every CR", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag = 0
  t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR
  t.lflag &= ~ECHOCTL
  d.setTermiosNow(t)
  const edit = "\r".repeat(TTY_MAX_CANON_LINE - 1)
  d.writeMaster(enc.encode(edit))
  t.cc[TermiosCC.VREPRINT] = 0x0d
  d.setTermiosNow(t)
  const count = TTY_OUTPUT_CAP
  expect(d.writeMaster(enc.encode("\r".repeat(count))).consumed).toBe(count)
  expect(d.masterIngress.size).toBe(0)
  expect(d.readMaster(count)).toEqual(data("\n".repeat(count)))
  d.writeMaster(enc.encode(eof))
  expect(d.readSlave(TTY_MAX_CANON_LINE)).toEqual(data(edit))
})

test("suppressed runs follow edits, including erase, append and the next record", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag = 0
  t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR | TermiosOFlag.ONLCR
  t.lflag &= ~ECHOCTL
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("\r\rab\r\rc\x7f\x7fX\r\r"))
  d.readMaster(32)
  d.writeMaster(enc.encode(reprint + eof + "\rY" + reprint + eof))
  expect(d.readMaster(64)).toEqual(data(reprint + "\r\nab\rX\rY" + reprint + "\r\nY"))
  expect(d.readSlave(32)).toEqual(data("\r\rab\rX\r\r"))
  expect(d.readSlave(32)).toEqual(data("\rY"))
})

test("partial transfer to raw input leaves the remaining CR runs aligned", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag = 0
  t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR | TermiosOFlag.ONLCR
  t.lflag &= ~(ECHOCTL | ECHO | ICANON)
  d.setTermiosNow(t)
  const fill = TTY_READABLE_CAP - 2
  expect(d.writeMaster(new Uint8Array(fill)).consumed).toBe(fill)
  t.lflag |= ICANON
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("ab\r\rX\r\rY"))
  t.lflag &= ~ICANON
  d.setTermiosNow(t)
  expect(d.fionreadBytes).toBe(TTY_READABLE_CAP)
  t.lflag |= ICANON | ECHO
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(reprint))
  expect(d.readMaster(32)).toEqual(data(reprint + "\r\nX\rY"))
})
