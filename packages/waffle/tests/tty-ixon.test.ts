import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MAX_CANON_LINE,
  TTY_OUTPUT_CAP,
  TTY_READABLE_CAP,
  TtyFlushSelector,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"

const stop = "\x13"
const start = "\x11"
const intr = "\x03"
const quote = "\x16"
const eof = "\x04"
const { IXON, IXANY, ISTRIP, IGNCR } = TermiosIFlag
const { ECHO, ICANON, NOFLSH } = TermiosLFlag
const { VSTART, VSTOP, VINTR } = TermiosCC
const enc = new TextEncoder()

function data(text: string, signals: readonly number[] = []): TtyReadOutcome {
  return { kind: "data", bytes: enc.encode(text), signals }
}

function flow(): TtyDiscipline {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.iflag |= IXON
  d.setTermiosNow(t)
  return d
}

function fill(d: TtyDiscipline, free: number): void {
  const n = TTY_OUTPUT_CAP - free
  expect(d.writeSlave(new Uint8Array(n).fill(0x78))).toBe(n)
}

test("IXON stays opt-in and its default keys otherwise reach the slave", () => {
  const d = new TtyDiscipline()
  expect(d.getTermios().iflag & IXON).toBe(0)
  d.writeMaster(enc.encode(stop + start + "\n"))
  expect(d.readSlave(8)).toEqual(data(stop + start + "\n"))
  expect(d.readMaster(8)).toEqual(data("^S^Q\r\n"))
})

test("stop holds only pending feedback and preserves readable slave output and prior echo", () => {
  const d = flow()
  d.writeSlave(enc.encode("out"))
  d.writeMaster(enc.encode("a"))
  d.writeMaster(enc.encode("b" + stop + "c\n" + stop))
  expect(d.masterReadiness().nbytes).toBe(4)
  expect(d.writeSlave(enc.encode("!"))).toBe(0)
  expect(d.readMaster(32)).toEqual(data("outa"))
  expect(d.readMaster(32)).toEqual({ kind: "would-block" })
  expect(d.readSlave(32)).toEqual(data("abc\n"))
  d.writeMaster(enc.encode(start + start))
  expect(d.writeSlave(enc.encode("!"))).toBe(1)
  expect(d.readMaster(32)).toEqual(data("bc\r\n!"))
})

test("stripped flow keys precede mapping and signals, START wins a shared key", () => {
  const d = flow()
  const t = d.getTermios()
  t.iflag |= ISTRIP
  t.cc[VSTOP] = t.cc[VINTR]!
  t.cc[VSTART] = 0x0d
  d.setTermiosNow(t)
  expect(d.writeMaster(Uint8Array.of(0x83)).signals).toEqual([])
  expect(d.slaveReadiness().writable).toBe(false)
  d.writeMaster(enc.encode("\r"))
  expect(d.slaveReadiness().writable).toBe(true)
  t.cc[VSTOP] = t.cc[VSTART]!
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("\r"))
  expect(d.slaveReadiness().writable).toBe(true)
  expect(d.readSlave(8)).toEqual({ kind: "would-block" })
  expect(d.pendingOutputBytes).toBe(0)
})

test("a quoted START remains data and a remapped START releases earlier echo", () => {
  const d = flow()
  d.writeMaster(enc.encode(stop + quote))
  d.writeMaster(enc.encode(start + "\n"))
  expect(d.readSlave(8)).toEqual(data(start + "\n"))
  const t = d.getTermios()
  t.cc[VSTART] = "#".charCodeAt(0)
  t.lflag &= ~ECHO
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(start + "\n"))
  expect(d.readSlave(8)).toEqual(data(start + "\n"))
  expect(d.pendingOutputBytes).toBe(0)
  d.writeMaster(enc.encode("#"))
  expect(d.readMaster(32)).toEqual(data("^\b^Q\r\n"))
})

test("disabled keys include NUL and clearing IXON restarts a raw slave", () => {
  const d = flow()
  const t = d.getTermios()
  t.cc[VSTART] = POSIX_VDISABLE
  t.lflag &= ~ICANON
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(stop + "\0" + start))
  expect(d.readSlave(32)).toEqual(data("\0" + start))
  expect(d.slaveReadiness().writable).toBe(false)
  t.iflag &= ~IXON
  d.setTermiosNow(t)
  expect(d.slaveReadiness().writable).toBe(true)
  expect(d.readMaster(32)).toEqual(data("^@^Q"))
})

test.each([false, true])("a mapped interrupt precedes IXANY, NOFLSH=%s", (keep) => {
  const d = flow()
  d.writeMaster(enc.encode(stop + "p"))
  const t = d.getTermios()
  t.iflag |= IXANY
  t.cc[VINTR] = 0x0a
  if (keep) t.lflag |= NOFLSH
  d.setTermiosNow(t)
  expect(d.writeMaster(enc.encode("\rZ" + eof)).signals).toEqual([Signal.SIGINT])
  expect(d.readMaster(32)).toEqual(data(keep ? "p^JZ" : "^JZ"))
  expect(d.readSlave(32)).toEqual(data(keep ? "pZ" : "Z"))
  expect(d.slaveReadiness().writable).toBe(true)
})

test("ignored CR restarts under IXANY without becoming input", () => {
  const d = flow()
  const t = d.getTermios()
  t.iflag |= IXANY | IGNCR
  d.setTermiosNow(t)
  d.writeMaster(enc.encode(stop + "\r"))
  expect(d.slaveReadiness().writable).toBe(true)
  d.writeMaster(enc.encode(eof))
  expect(d.readSlave(4)).toEqual(data(""))
  expect(d.pendingOutputBytes).toBe(0)
})

test("a flushing signal preserves only the protected hidden prefix", () => {
  const d = flow()
  const prefix = "p".repeat(256)
  d.writeMaster(enc.encode(stop + prefix + "x"))
  expect(d.pendingOutputBytes).toBe(0)
  expect(d.writeMaster(enc.encode(intr)).signals).toEqual([Signal.SIGINT])
  expect(d.readMaster(512)).toEqual(data(prefix + "^C"))
})

test.each(["retry", "flush", "remap"])(
  "a blocked interrupt releases intact feedback before %s",
  (action) => {
    const d = flow()
    fill(d, 1)
    expect(d.writeMaster(enc.encode(stop + "p" + intr)).signals).toEqual([])
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP)
    expect(d.masterIngress.size).toBe(1)
    if (action === "flush") d.flush(TtyFlushSelector.TCIFLUSH)
    if (action === "remap") {
      const t = d.getTermios()
      t.cc[VINTR] = POSIX_VDISABLE
      d.setTermiosNow(t)
    }
    const signals = action === "retry" ? [Signal.SIGINT] : []
    expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
      data("x".repeat(TTY_OUTPUT_CAP - 1) + "p", signals),
    )
    expect(d.masterIngress.size).toBe(0)
    d.writeMaster(enc.encode(eof))
    expect(d.readSlave(8)).toEqual(data(action === "remap" ? "p" + intr : ""))
  },
)

test.each([TtyFlushSelector.TCOFLUSH, TtyFlushSelector.TCIOFLUSH])(
  "flush %d drops visible output only",
  (selector) => {
    const d = flow()
    d.writeSlave(enc.encode("prompt"))
    d.writeMaster(enc.encode(stop + "a\n"))
    d.flush(selector)
    expect(d.pendingOutputBytes).toBe(0)
    d.writeMaster(enc.encode(start))
    expect(d.readMaster(32)).toEqual(data("a\r\n"))
    expect(d.fionreadBytes).toBe(selector === TtyFlushSelector.TCOFLUSH ? 2 : 0)
  },
)

test.each([0, 1, 2])("a stopped caret never tears with %d free bytes", (free) => {
  const d = flow()
  fill(d, free)
  d.writeMaster(enc.encode(stop + "\x01"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - free)))
  d.writeMaster(enc.encode("z\n" + start))
  expect(d.readSlave(32)).toEqual(data("\x01z\n"))
  expect(d.pendingOutputBytes).toBe(free === 2 ? 5 : 0)
  if (free === 2) expect(d.readMaster(32)).toEqual(data("^Az\r\n"))
  d.writeMaster(enc.encode("Z"))
  expect(d.readMaster(32)).toEqual(data("Z"))
})

test("held echo saturation keeps quoting, editing, redraw recognition and START live", () => {
  const d = flow()
  const line = "a".repeat(1023) + "\n"
  for (let i = 0; i < 80; i++) {
    if (!i) d.writeMaster(enc.encode(stop))
    d.writeMaster(enc.encode(line))
    expect(d.readSlave(2048)).toEqual(data(line))
  }
  d.writeMaster(enc.encode("ab\x12\x7f" + quote + start + "\n" + start))
  expect(d.readSlave(32)).toEqual(data("a" + start + "\n"))
  const expected = ("a".repeat(1023) + "\r\n").repeat(63) + "a".repeat(961)
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data(expected))
})

test("failed reprint rolls back its entire echo and cannot strand START", () => {
  const d = flow()
  fill(d, 7)
  d.writeMaster(enc.encode(stop + "ab" + "\x12".repeat(1000) + "c" + eof + start))
  expect(d.readSlave(8)).toEqual(data("abc"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 7) + "ab"))
})

test("suppression applies to ECHONL and the overflow bell without changing control recognition", () => {
  const d = flow()
  const t = d.getTermios()
  t.lflag = (t.lflag & ~ECHO) | TermiosLFlag.ECHONL
  d.setTermiosNow(t)
  fill(d, 1)
  d.writeMaster(enc.encode(stop + "\n"))
  expect(d.readSlave(8)).toEqual(data("\n"))
  d.readMaster(TTY_OUTPUT_CAP)
  const line = "p".repeat(TTY_MAX_CANON_LINE - 1)
  d.writeMaster(enc.encode(line + "!" + eof + start))
  expect(d.readSlave(TTY_MAX_CANON_LINE)).toEqual(data(line))
  expect(d.pendingOutputBytes).toBe(0)
})

test("a committed stopped bell protects the edit before an interrupt", () => {
  const d = flow()
  const line = "a".repeat(TTY_MAX_CANON_LINE - 1)
  d.writeMaster(enc.encode(stop + line + "!"))
  expect(d.pendingOutputBytes).toBe(0)
  expect(d.writeMaster(enc.encode(intr)).signals).toEqual([Signal.SIGINT])
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data(line + "\x07^C"))
})

test("a suppressed CR can write at full capacity only after START", () => {
  const d = flow()
  const t = d.getTermios()
  t.oflag |= TermiosOFlag.ONOCR
  d.setTermiosNow(t)
  d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP))
  d.writeMaster(enc.encode(stop))
  expect(d.writeSlave(enc.encode("\r"))).toBe(0)
  d.writeMaster(enc.encode(start))
  expect(d.slaveReadiness().writable).toBe(false)
  expect(d.writeSlave(enc.encode("\r"))).toBe(1)
})

test.each([0, 1])(
  "input space, not echo suppression, admits the byte before START with %d slots",
  (free) => {
    const d = flow()
    const t = d.getTermios()
    t.lflag &= ~(ICANON | ECHO)
    d.setTermiosNow(t)
    d.writeMaster(new Uint8Array(TTY_READABLE_CAP - free))
    t.lflag |= ECHO
    d.setTermiosNow(t)
    d.writeMaster(enc.encode(stop + "a" + start))
    expect(d.masterIngress.size).toBe(free ? 0 : 2)
    expect(d.slaveReadiness().writable).toBe(Boolean(free))
    d.readSlave(1)
    expect(d.masterIngress.size).toBe(0)
    expect(d.readMaster(4)).toEqual(data("a"))
  },
)

test("partial reads across wraparound keep protected echo hidden and restore both columns", () => {
  const d = flow()
  fill(d, 1)
  d.readMaster(TTY_OUTPUT_CAP)
  d.writeSlave(enc.encode("abc"))
  d.writeMaster(enc.encode(stop + "p".repeat(256) + "x\n"))
  expect(d.readMaster(2)).toEqual(data("ab"))
  expect(d.masterReadiness().nbytes).toBe(1)
  expect(d.writeMaster(enc.encode(intr + "\t\x7f")).signals).toEqual([Signal.SIGINT])
  expect(d.readMaster(512)).toEqual(data("c" + "p".repeat(256) + "^C\t\b\b\b\b"))
})

test("a quoted control stays literal after feedback suppression", () => {
  const d = flow()
  fill(d, 1)
  d.writeMaster(enc.encode(stop + quote + start + "\n"))
  expect(d.readSlave(8)).toEqual(data(start + "\n"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 1)))
  expect(d.slaveReadiness().writable).toBe(false)
  d.writeMaster(enc.encode(start))
  expect(d.pendingOutputBytes).toBe(0)
})

test.each([
  { key: "\x7f", kept: "a" },
  { key: "\x15", kept: "" },
  { key: "\x17", kept: "" },
])("an edit still commits when stopped feedback cannot fit %#", ({ key, kept }) => {
  const d = flow()
  fill(d, 4)
  d.writeMaster(enc.encode(stop + "ab" + key + "Z\n" + start))
  expect(d.readSlave(8)).toEqual(data(kept + "Z\n"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(data("x".repeat(TTY_OUTPUT_CAP - 4) + "ab"))
})

test("master close abandons held feedback and leaves the visible prefix intact", () => {
  const d = flow()
  d.writeSlave(enc.encode("p"))
  d.writeMaster(enc.encode(stop + "held\n"))
  d.onMasterClose()
  expect(d.readMaster(32)).toEqual(data("p"))
  expect(d.readMaster(32)).toEqual({ kind: "eio" })
  expect(d.writeSlave(enc.encode("z"))).toBe(-1)
})
