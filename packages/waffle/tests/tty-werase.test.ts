import { expect, test } from "bun:test"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import {
  POSIX_VDISABLE,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TTY_MAX_CANON_LINE,
  TTY_OUTPUT_CAP,
} from "../proc/tty/table.js"

const enc = new TextEncoder()
const erase = "\x17"
const quote = "\x16"
const wipe = "\b \b"
const { ECHO, ECHOCTL, ECHOE, ICANON, IEXTEN } = TermiosLFlag

function data(text: string): TtyReadOutcome {
  return { kind: "data", signals: [], bytes: enc.encode(text) }
}

test.each([
  { input: "one.two/?  ", kept: "one." },
  { input: "ab _x2_A", kept: "ab " },
  { input: "ab-* \t", kept: "" },
  { input: "  .-  ", kept: "" },
  { input: "", kept: "" },
  { input: "a b c" + erase, kept: "a " },
  { input: "a xéz", kept: "a " },
  { input: "a x😀z", kept: "a " },
  // U+05D0 starts with 0xd7, a separator in Linux's byte classification.
  { input: "a x\u05d0z", kept: "a x\u05d0" },
  { input: "a b" + quote + "\n" + quote + "\x03", kept: "a " },
])("word erase stays within the active edit %#", ({ input, kept }) => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("p\n" + input))
  expect(d.writeMaster(enc.encode(erase + "Z\n")).signals).toEqual([])
  expect(d.readSlave(64)).toEqual(data("p\n"))
  expect(d.readSlave(64)).toEqual(data(kept + "Z\n"))
})

test.each([
  { slot: 0x23, clear: 0, key: "#", kept: "a " },
  { slot: 0x23, clear: 0, key: erase, kept: "a b" + erase },
  { slot: POSIX_VDISABLE, clear: 0, key: erase + "\0", kept: "a b" + erase + "\0" },
  { slot: 0x17, clear: IEXTEN, key: erase, kept: "a b" + erase },
  { slot: 0x17, clear: ICANON, key: erase, kept: "a b" + erase },
  { slot: 0x17, clear: 0, key: quote + erase, kept: "a b" + erase },
])("configured, disabled and quoted word erase %#", ({ slot, clear, key, kept }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[TermiosCC.VWERASE] = slot
  t.lflag &= ~clear
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("a b" + key + "Z\n"))
  expect(d.readSlave(32)).toEqual(data(kept + "Z\n"))
})

test.each([
  { other: TermiosCC.VERASE, kept: "A b" },
  { other: TermiosCC.VKILL, kept: "A " },
  { other: TermiosCC.VLNEXT, kept: "A " },
  { other: TermiosCC.VEOF, kept: "A " },
  { other: TermiosCC.VEOL, kept: "A " },
])("word erase shares a key with slot $other", ({ other, kept }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.cc[other] = t.cc[TermiosCC.VWERASE]!
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("A bc" + erase + "Z\n"))
  expect(d.readSlave(16)).toEqual(data(kept + "Z\n"))
})

test("a shared kill and word erase key still erases one word with IEXTEN off", () => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag &= ~IEXTEN
  t.cc[TermiosCC.VKILL] = t.cc[TermiosCC.VWERASE]!
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("A bc" + erase + "Z\n"))
  expect(d.readSlave(16)).toEqual(data("A Z\n"))
  expect(d.readMaster(32)).toEqual(data("A bc" + wipe.repeat(2) + "Z\r\n"))
})

test("word erase respects byte mode and incomplete UTF-8", () => {
  const d = new TtyDiscipline()
  d.writeMaster(Uint8Array.of(0x80, 0xbf, 0x61, 0xe2, 0x82, 0x17, 0x0a))
  expect(d.readSlave(8)).toEqual({
    kind: "data",
    signals: [],
    bytes: Uint8Array.of(0x80, 0xbf, 0x0a),
  })
  const t = d.getTermios()
  t.iflag &= ~TermiosIFlag.IUTF8
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("a xéz" + erase + "\n"))
  expect(d.readSlave(32)).toEqual(data("a xé\n"))
})

test.each([
  { clear: 0, output: "a b^A" + wipe.repeat(3) },
  { clear: ECHOE, output: "a b^A" + wipe.repeat(3) },
  { clear: ECHOCTL, output: "a b\x01" + wipe },
  { clear: ECHO, output: "" },
])("word erase uses visual width even without ECHOE %#", ({ clear, output }) => {
  const d = new TtyDiscipline()
  const t = d.getTermios()
  t.lflag &= ~clear
  d.setTermiosNow(t)
  d.writeMaster(enc.encode("a b\x01" + erase + "\x04"))
  expect(d.readSlave(32)).toEqual(data("a "))
  if (output) expect(d.readMaster(64)).toEqual(data(output))
  else expect(d.pendingOutputBytes).toBe(0)
})

test("tab, control and UTF-8 wipes commit together before the following EOF", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("a é\t \t\x01"))
  d.readMaster(64)
  const echo = wipe.repeat(2) + "\b".repeat(7) + wipe + "\b".repeat(5) + wipe
  expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x78))).toBe(TTY_OUTPUT_CAP)
  d.writeMaster(enc.encode(erase + "\x04"))
  for (let free = 0; free < echo.length; free++) {
    expect(d.masterIngress.size).toBe(2)
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - free)
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(1)).toEqual(data("x"))
  }
  expect(d.readSlave(32)).toEqual(data("a "))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
    data("x".repeat(TTY_OUTPUT_CAP - echo.length) + echo),
  )
})

test("a blocked word erase cannot partially edit input before a raw switch", () => {
  const d = new TtyDiscipline()
  d.writeMaster(enc.encode("ab"))
  d.readMaster(2)
  const fill = TTY_OUTPUT_CAP - 5
  d.writeSlave(new Uint8Array(fill))
  d.writeMaster(enc.encode(erase))
  const t = d.getTermios()
  t.lflag &= ~(ICANON | ECHO)
  d.setTermiosNow(t)
  expect(d.readSlave(16)).toEqual(data("ab" + erase))
  expect(d.pendingOutputBytes).toBe(fill)
})

test("even a maximum edit of tabs can be erased in one bounded echo", () => {
  const d = new TtyDiscipline()
  const tabs = TTY_MAX_CANON_LINE - 1
  d.writeMaster(enc.encode("\t".repeat(tabs) + erase + "Z\n"))
  expect(d.readSlave(16)).toEqual(data("Z\n"))
  expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual(
    data("\t".repeat(tabs) + "\b".repeat(8 * tabs) + "Z\r\n"),
  )
})
