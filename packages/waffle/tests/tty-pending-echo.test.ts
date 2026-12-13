import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MASTER_INGRESS_CAP,
  TTY_MAX_CANON_LINE,
  TTY_OUTPUT_CAP,
  TtyFlushSelector,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"

const enc = new TextEncoder()
const intr = "\x03"
const eof = "\x04"
const { ECHO, ECHOCTL, ECHONL, ICANON, ISIG, NOFLSH } = TermiosLFlag
const { SIGINT, SIGQUIT, SIGTSTP } = Signal

function data(text: string, signals: readonly number[] = []): TtyReadOutcome {
  return { kind: "data", signals, bytes: enc.encode(text) }
}

function fill(d: TtyDiscipline, free: number): void {
  const n = TTY_OUTPUT_CAP - free
  expect(d.writeSlave(new Uint8Array(n).fill(0x78))).toBe(n)
}

test.each([
  { key: intr, echo: "^C", signal: SIGINT },
  { key: "\x1c", echo: "^\\", signal: SIGQUIT },
  { key: "\x1a", echo: "^Z", signal: SIGTSTP },
])(
  "signal $signal flushes pending echo but preserves unread master bytes",
  ({ key, echo, signal }) => {
    const d = new TtyDiscipline()
    d.writeSlave(enc.encode("out"))
    d.writeMaster(enc.encode("old"))
    expect(d.masterReadiness().nbytes).toBe(6)
    expect(d.writeMaster(enc.encode("x\ny" + eof + "pending" + key + "Z\n")).signals).toEqual([
      signal,
    ])
    expect(d.readMaster(64)).toEqual(data("outold" + echo + "Z\r\n"))
    expect(d.readSlave(32)).toEqual(data("Z\n"))
    expect(d.slaveReadiness().readable).toBe(false)
  },
)

test.each([
  { prefix: "abc", clear: ICANON, echo: "^CZ^J", input: "Z\n" },
  { prefix: "ab\x12", clear: 0, echo: "^CZ\r\n", input: "Z\n" },
  { prefix: "ab\x15c", clear: 0, echo: "^CZ\r\n", input: "Z\n" },
  { prefix: "ab\x7f", clear: 0, echo: "^CZ\r\n", input: "Z\n" },
  { prefix: "a\x16", clear: 0, echo: "a^\b^CZ\r\n", input: "a\x03Z\n" },
  { prefix: "abc", clear: ISIG, echo: "abc^CZ\r\n", input: "abc\x03Z\n" },
])("signal selection and pending feedback %#", ({ prefix, clear, echo, input }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag &= ~clear
  d.setTermiosNow(t)
  const result = d.writeMaster(enc.encode(prefix + intr + "Z\n"))
  expect(result.signals).toEqual(input.includes(intr) ? [] : [SIGINT])
  expect(d.readMaster(32)).toEqual(data(echo))
  expect(d.readSlave(32)).toEqual(data(input))
})

test("disabled VINTR keeps the entire input and its echo", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VINTR] = POSIX_VDISABLE
  d.setTermiosNow(t)
  expect(d.writeMaster(enc.encode("x\x03\0\n")).signals).toEqual([])
  expect(d.readMaster(32)).toEqual(data("x^C^@\r\n"))
  expect(d.readSlave(32)).toEqual(data("x\x03\0\n"))
})

test("NOFLSH keeps preceding record, edit and signal echoes in order", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag |= NOFLSH
  d.setTermiosNow(t)
  expect(d.writeMaster(enc.encode("p\nx\x1cy\x03Z\n")).signals).toEqual([SIGQUIT, SIGINT])
  expect(d.readMaster(32)).toEqual(data("p\r\nx^\\y^CZ\r\n"))
  expect(d.readSlave(32)).toEqual(data("p\n"))
  expect(d.readSlave(32)).toEqual(data("xyZ\n"))
})

test.each([false, true])("silent signal with pending ECHONL, NOFLSH=%s", (keep) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag = (t.lflag & ~ECHO) | ECHONL
  if (keep) t.lflag |= NOFLSH
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("p\n"))
  expect(d.writeMaster(enc.encode("q\n" + intr)).signals).toEqual([SIGINT])
  expect(d.readMaster(16)).toEqual(data(keep ? "\r\n\r\n" : "\r\n"))
  if (keep) {
    expect(d.readSlave(8)).toEqual(data("p\n"))
    expect(d.readSlave(8)).toEqual(data("q\n"))
  }
  expect(d.readSlave(8)).toEqual({ kind: "would-block" })
})

test("one write can publish echo in a first drain before a signal in the next", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag |= TermiosIFlag.IGNCR
  d.setTermiosNow(t)
  const bytes = enc.encode("\r".repeat(TTY_MASTER_INGRESS_CAP - 1) + "xy" + intr + "Z\n")
  expect(d.writeMaster(bytes)).toEqual({ consumed: bytes.length, signals: [SIGINT] })
  expect(d.readMaster(32)).toEqual(data("x^CZ\r\n"))
  expect(d.readSlave(32)).toEqual(data("Z\n"))
})

test("two queued writes can share one resumed drain, wrapping the ring", () => {
  const d = new TtyDiscipline()
  d.writeSlave(enc.encode("x".repeat(TTY_OUTPUT_CAP - 1)))
  d.readMaster(TTY_OUTPUT_CAP)
  fill(d, 0)
  expect(d.writeMaster(enc.encode("x")).signals).toEqual([])
  expect(d.writeMaster(enc.encode(intr + "Z\n")).signals).toEqual([])
  expect(d.masterIngress.size).toBe(4)
  expect(d.readMaster(2)).toEqual(data("xx", [SIGINT]))
  expect(d.masterIngress.size).toBe(2)
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 2) + "^C"))
  expect(d.readMaster(8)).toEqual(data("Z\r\n"))
  expect(d.readSlave(8)).toEqual(data("Z\n"))
})

test("one slot protects the earlier echo when the signal cannot commit", () => {
  const d = new TtyDiscipline()
  fill(d, 1)
  expect(d.writeMaster(enc.encode("a" + intr)).signals).toEqual([])
  expect(d.masterIngress.size).toBe(1)
  expect(d.readMaster(1)).toEqual(data("x"))
  expect(d.readMaster(1)).toEqual(data("x", [SIGINT]))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 3) + "a^C"))
})

test("a pair can replace pending output even when no free slots remain", () => {
  const d = new TtyDiscipline()
  fill(d, 2)
  expect(d.writeMaster(enc.encode("ab" + intr)).signals).toEqual([SIGINT])
  expect(d.masterIngress.size).toBe(0)
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 2) + "^C"))
})

test.each([
  { prior: "", pending: "abc", echo: "" },
  { prior: "p", pending: "\n", echo: "p\r" },
])("ONOCR uses the column before pending input %#", ({ prior, pending, echo }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag &= ~TermiosIFlag.ICRNL
  t.lflag &= ~ECHOCTL
  t.oflag |= TermiosOFlag.ONOCR
  t.cc[TermiosCC.VINTR] = 0x0d
  d.setTermiosNow(t)
  d.writeSlave(enc.encode(prior))
  expect(d.writeMaster(enc.encode(pending + "\r")).signals).toEqual([SIGINT])
  expect(d.pendingOutputBytes).toBe(echo.length)
  if (echo) expect(d.readMaster(16)).toEqual(data(echo))
  expect(d.masterIngress.size).toBe(0)
})

test("a tab after a flushing signal starts from the restored prompt and caret", () => {
  const d = new TtyDiscipline()
  d.writeSlave(enc.encode("ppp"))
  d.writeMaster(enc.encode("abc\n\x03\t\x7fZ\n"))
  expect(d.readMaster(32)).toEqual(data("ppp^C\t\b\b\bZ\r\n"))
  expect(d.readSlave(32)).toEqual(data("Z\n"))
})

test.each([
  { edit: "x".repeat(255), kept: "" },
  { edit: "x".repeat(256), kept: "x".repeat(256) },
  { edit: "x".repeat(255) + "\x01", kept: "x".repeat(255) + "^A" },
  { edit: "x".repeat(254) + "\n", kept: "x".repeat(254) + "\r\n" },
  { edit: "x".repeat(512) + "b", kept: "x".repeat(512) },
])("Waffle protects whole echoes after 256 emitted bytes %#", ({ edit, kept }) => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode(edit + intr))
  expect(d.readMaster(1024)).toEqual(data(kept + "^C"))
})

test.each([true, false])(
  "a committed overflow bell protects the preceding suffix, IMAXBEL=%s",
  (bell) => {
    const d = new TtyDiscipline()
    const t = d.getTermios()
    if (!bell) t.iflag &= ~TermiosIFlag.IMAXBEL
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("x".repeat(TTY_MAX_CANON_LINE - 2)))
    d.readMaster(TTY_OUTPUT_CAP)
    d.writeMaster(enc.encode("a!\x03"))
    expect(d.readMaster(16)).toEqual(data(bell ? "a\x07^C" : "^C"))
  },
)

test("a complete redraw crosses the checkpoint before the next signal", () => {
  const d = new TtyDiscipline()
  const line = "x".repeat(TTY_MAX_CANON_LINE - 1)
  d.writeMaster(enc.encode(line))
  d.readMaster(TTY_OUTPUT_CAP)
  d.writeMaster(enc.encode("\x12" + intr))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("^R\r\n" + line + "^C"))
})

test("a blocked signal honors a mode change or input flush without retracting echo", () => {
  const d = new TtyDiscipline()
  fill(d, 1)
  d.writeMaster(enc.encode("a" + intr))
  const t = d.getTermios()
  t.lflag &= ~ECHO
  expect(d.setTermiosNow(t)).toEqual([SIGINT])
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 1) + "a"))
  t.lflag |= ECHO
  d.setTermiosNow(t)
  fill(d, 0)
  d.writeMaster(enc.encode(intr))
  expect(d.flush(TtyFlushSelector.TCIFLUSH)).toEqual([])
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP)))
})

test("NOFLSH cannot reclaim echo space and a hangup cancels a blocked signal", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag |= NOFLSH
  d.setTermiosNow(t)
  fill(d, 2)
  expect(d.writeMaster(enc.encode("ab" + intr)).signals).toEqual([])
  expect(d.masterIngress.size).toBe(1)
  d.onMasterClose()
  expect(d.masterIngress.size).toBe(0)
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 2) + "ab"))
  expect(d.readMaster(1)).toEqual({ kind: "eio" })
})

test("a failed redraw cannot expose partial output or let a later signal pass", () => {
  const d = new TtyDiscipline()
  fill(d, 6)
  expect(d.writeMaster(enc.encode("ab\x12" + intr)).signals).toEqual([])
  expect(d.masterIngress.size).toBe(2)
  expect(d.readMaster(2)).toEqual(data("xx", [SIGINT]))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 8) + "ab^C"))
})
