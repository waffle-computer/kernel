import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosLFlag,
  TermiosOFlag,
  TTY_OUTPUT_CAP,
} from "../proc/tty/table.js"

const enc = new TextEncoder()
const kill = "\x15"
const eof = "\x04"
const { ECHO, ECHOCTL, ECHOK, ICANON, IEXTEN } = TermiosLFlag

function data(text: string): TtyReadOutcome {
  return { kind: "data", signals: [], bytes: enc.encode(text) }
}

test.each([
  { key: kill, clear: 0, echo: "^U\r\n" },
  { key: kill, clear: ECHOK, echo: "^U" },
  { key: kill, clear: ECHOCTL, echo: kill + "\r\n" },
  { key: kill, clear: ECHOCTL | ECHOK, echo: kill },
  { key: kill, clear: ECHO, echo: "" },
  { key: "#", clear: 0, echo: "#\r\n" },
  { key: "#", clear: IEXTEN | ECHOK, echo: "#" },
  { key: "\x7f", clear: 0, echo: "^?\r\n" },
  { key: "\t", clear: 0, echo: "\t\r\n" },
  { key: "\n", clear: 0, echo: "^J\r\n" },
])("kill echoes once for the nonempty edit only %#", ({ key, clear, echo }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VKILL] = key.charCodeAt(0)
  t.cc[TermiosCC.VERASE] = POSIX_VDISABLE
  t.lflag &= ~clear
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("p" + eof + "aé"))
  d.readMaster(32)
  d.writeMaster(enc.encode(key + key))
  if (echo) expect(d.readMaster(32)).toEqual(data(echo))
  else expect(d.pendingOutputBytes).toBe(0)
  expect(d.readSlave(32)).toEqual(data("p"))
  expect(d.slaveReadiness().readable).toBe(false)
  d.writeMaster(enc.encode("Z" + eof))
  expect(d.readSlave(32)).toEqual(data("Z"))
})

test.each([
  { slot: TermiosCC.VREPRINT, echo: "#\r\n", record: "Z\n" },
  { slot: TermiosCC.VERASE, echo: "\b \b", record: "A bZ\n" },
  { slot: TermiosCC.VWERASE, echo: "\b \b\b \b", record: "A Z\n" },
])("kill shares a printable key with slot $slot", ({ slot, echo, record }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VKILL] = "#".charCodeAt(0)
  t.cc[slot] = t.cc[TermiosCC.VKILL]!
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("A bc#Z\n"))
  expect(d.readMaster(32)).toEqual(data("A bc" + echo + "Z\r\n"))
  expect(d.readSlave(32)).toEqual(data(record))
})

test.each([
  { key: kill, clear: 0, echo: "^U\r\n" },
  { key: kill, clear: ECHOK, echo: "^U" },
  { key: "#", clear: 0, echo: "#\r\n" },
  { key: "\n", clear: ECHOCTL, echo: "\r\n\r\n" },
])("kill waits for every byte of its echo before the following EOF %#", ({ key, clear, echo }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VKILL] = key.charCodeAt(0)
  t.lflag &= ~clear
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("abc"))
  d.readMaster(3)
  expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x78))).toBe(TTY_OUTPUT_CAP)
  d.writeMaster(enc.encode(key + eof))
  for (let free = 0; free < echo.length; free++) {
    expect(d.masterIngress.size).toBe(2)
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - free)
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(1)).toEqual(data("x"))
  }
  expect(d.readSlave(32)).toEqual(data(""))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
    data("x".repeat(TTY_OUTPUT_CAP - echo.length) + echo),
  )
})

test("a blocked kill leaves the full edit and key available on a raw switch", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("abc"))
  d.readMaster(3)
  const fill = TTY_OUTPUT_CAP - 3
  d.writeSlave(new Uint8Array(fill))
  d.writeMaster(enc.encode(kill + "Z"))
  const t = d.getTermios()
  t.lflag &= ~(ICANON | ECHO)
  d.setTermiosNow(t)
  expect(d.pendingOutputBytes).toBe(fill)
  expect(d.readSlave(32)).toEqual(data("abc" + kill + "Z"))
})

test("ECHOK produces a single LF with output processing disabled", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.oflag &= ~TermiosOFlag.OPOST
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("abc" + kill + "Z\n"))
  expect(d.readMaster(32)).toEqual(data("abc^U\nZ\n"))
  expect(d.readSlave(32)).toEqual(data("Z\n"))
})
