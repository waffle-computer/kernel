import { describe, expect, test } from "bun:test"
import { TtyDiscipline } from "../proc/tty/discipline.js"
import {
  createDefaultTermios,
  decodeTermios,
  decodeWinsize,
  encodeTermios,
  encodeWinsize,
  POSIX_VDISABLE,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TTY_MASTER_INGRESS_CAP,
  TTY_MAX_CANON_LINE,
  TTY_MAX_CANON_RECORDS,
  TTY_OUTPUT_CAP,
  TtyFlushSelector,
  TtyRole,
  WINSIZE_BYTES,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

function openDiscipline(): TtyDiscipline {
  const d = new TtyDiscipline()
  d.hadSlave = true
  d.slaveHolds = 1
  return d
}

function readAllSlave(d: TtyDiscipline, maxChunk = 4096): string {
  const parts: string[] = []
  for (;;) {
    const res = d.readSlave(maxChunk, false, true)
    if (res.kind !== "data" || res.bytes.byteLength === 0) break
    parts.push(dec.decode(res.bytes))
  }
  return parts.join("")
}

function readAllMaster(d: TtyDiscipline, maxChunk = 65_536): string {
  const parts: string[] = []
  for (;;) {
    const res = d.readMaster(maxChunk)
    if (res.kind !== "data" || res.bytes.byteLength === 0) break
    parts.push(dec.decode(res.bytes))
  }
  return parts.join("")
}

describe("TTY termios & winsize wire codecs", () => {
  test("60-byte musl struct termios and 8-byte struct winsize round-trip at exact offsets", () => {
    const t = createDefaultTermios()
    t.iflag = TermiosIFlag.ICRNL | TermiosIFlag.ISTRIP
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONLCR
    t.cflag = 0x1234_5678
    t.lflag = TermiosLFlag.ICANON | TermiosLFlag.ECHO | TermiosLFlag.ISIG
    t.line = 7
    t.cc[TermiosCC.VMIN] = 3
    t.cc[TermiosCC.VTIME] = 5
    t.cc[TermiosCC.VINTR] = 0x03
    t.ispeed = 38400
    t.ospeed = 115200

    const buf = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, buf)
    const view = new DataView(buf.buffer)
    expect(view.getUint32(0, true)).toBe(t.iflag)
    expect(view.getUint32(4, true)).toBe(t.oflag)
    expect(view.getUint32(8, true)).toBe(t.cflag)
    expect(view.getUint32(12, true)).toBe(t.lflag)
    expect(buf[16]).toBe(7)
    expect(buf[17 + TermiosCC.VMIN]).toBe(3)
    expect(buf[17 + TermiosCC.VTIME]).toBe(5)
    expect(view.getUint32(52, true)).toBe(38400)
    expect(view.getUint32(56, true)).toBe(115200)

    const decoded = decodeTermios(buf)
    expect(decoded.iflag).toBe(t.iflag)
    expect(decoded.oflag).toBe(t.oflag)
    expect(decoded.cflag).toBe(t.cflag)
    expect(decoded.lflag).toBe(t.lflag)
    expect(decoded.line).toBe(7)
    expect(decoded.cc[TermiosCC.VMIN]).toBe(3)
    expect(decoded.cc[TermiosCC.VTIME]).toBe(5)
    expect(decoded.ispeed).toBe(38400)
    expect(decoded.ospeed).toBe(115200)

    const wsBuf = new Uint8Array(WINSIZE_BYTES)
    encodeWinsize({ rows: 42, cols: 132, xpixel: 1056, ypixel: 672 }, wsBuf)
    expect(decodeWinsize(wsBuf)).toEqual({ rows: 42, cols: 132, xpixel: 1056, ypixel: 672 })
  })
})

function expectAtomicEcho(d: TtyDiscipline, input: Uint8Array, echo: string, slave: string) {
  const size = enc.encode(echo).length
  expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x78))).toBe(TTY_OUTPUT_CAP)
  expect(d.writeMaster(input).consumed).toBe(input.length)
  for (let free = 0; free < size; free++) {
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - free)
    expect(d.masterIngress.size).toBe(input.length)
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(1)).toEqual({ kind: "data", signals: [], bytes: enc.encode("x") })
  }
  expect(d.masterIngress.size).toBe(0)
  expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(slave) })
  expect(readAllMaster(d)).toBe("x".repeat(TTY_OUTPUT_CAP - size) + echo)
}

describe("PTY signal echo", () => {
  const { ECHO, ECHOCTL, NOFLSH, ISIG } = TermiosLFlag
  const { VINTR, VQUIT, VSUSP } = TermiosCC

  test.each([
    { slot: VINTR, signal: Signal.SIGINT, key: "\x03", display: "^C" },
    { slot: VQUIT, signal: Signal.SIGQUIT, key: "\x1c", display: "^\\" },
    { slot: VSUSP, signal: Signal.SIGTSTP, key: "\x1a", display: "^Z" },
    { slot: VINTR, signal: Signal.SIGINT, key: "\x7f", display: "^?" },
    { slot: VQUIT, signal: Signal.SIGQUIT, key: "\x7f", display: "^?" },
    { slot: VSUSP, signal: Signal.SIGTSTP, key: "\x7f", display: "^?" },
    { slot: VSUSP, signal: Signal.SIGTSTP, key: "#", display: "#" },
  ])(
    "signal $signal echoes $display without a trailing newline",
    ({ slot, signal, key, display }) => {
      const d = openDiscipline()
      const t = d.getTermios()
      t.cc[slot] = key.charCodeAt(0)
      d.setTermiosNow(t)
      expect(d.writeMaster(enc.encode(key + "Z\n")).signals).toEqual([signal])
      expect(readAllMaster(d)).toBe(display + "Z\r\n")
      expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("Z\n") })
    },
  )

  test.each([{ keep: true }, { keep: false }])(
    "NOFLSH=$keep controls input retention independently of echo",
    ({ keep }) => {
      const d = openDiscipline()
      const t = d.getTermios()
      if (keep) t.lflag |= NOFLSH
      d.setTermiosNow(t)
      d.writeMaster(enc.encode("p\nq"))
      expect(readAllMaster(d)).toBe("p\r\nq")
      expect(d.writeMaster(enc.encode("\x1aZ\n")).signals).toEqual([Signal.SIGTSTP])
      expect(readAllMaster(d)).toBe("^ZZ\r\n")
      for (const line of keep ? ["p\n", "qZ\n"] : ["Z\n"]) {
        expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(line) })
      }
      expect(d.readSlave(1)).toEqual({ kind: "would-block" })
    },
  )

  test.each([
    { clear: ECHO, echo: "", signals: [Signal.SIGQUIT], slave: "Z\n" },
    { clear: ECHOCTL, echo: "\x7fZ\r\n", signals: [Signal.SIGQUIT], slave: "Z\n" },
    { clear: ISIG, echo: "^?Z\r\n", signals: [], slave: "\x7fZ\n" },
  ])("DEL with local flag $clear disabled", ({ clear, echo, signals, slave }) => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~clear
    t.cc[VQUIT] = 0x7f
    t.cc[TermiosCC.VERASE] = POSIX_VDISABLE
    d.setTermiosNow(t)
    expect(d.writeMaster(enc.encode("\x7fZ\n")).signals).toEqual(signals)
    expect(readAllMaster(d)).toBe(echo)
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(slave) })
  })

  test("a blocked signal waits for both caret bytes before flushing and firing once", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.cc[VINTR] = 0x7f
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("a\n"))
    expect(readAllMaster(d)).toBe("a\r\n")
    expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x78))).toBe(TTY_OUTPUT_CAP)
    expect(d.writeMaster(Uint8Array.of(0x7f)).signals).toEqual([])
    expect(d.readMaster(1)).toEqual({ kind: "data", signals: [], bytes: enc.encode("x") })
    expect(d.fionreadBytes).toBe(2)
    expect(d.masterIngress.size).toBe(1)
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP - 1)
    expect(d.readMaster(1)).toEqual({
      kind: "data",
      signals: [Signal.SIGINT],
      bytes: enc.encode("x"),
    })
    expect(d.masterIngress.size).toBe(0)
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(TTY_OUTPUT_CAP)).toEqual({
      kind: "data",
      signals: [],
      bytes: enc.encode("x".repeat(TTY_OUTPUT_CAP - 2) + "^?"),
    })
  })
})

describe("PTY erase echo", () => {
  const { ECHO, ECHOE, ECHOCTL } = TermiosLFlag
  const visual = ECHO | ECHOE | ECHOCTL
  const wipe = "\b \b"

  function terminal(flags: number, erase = 0x7f) {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag = (t.lflag & ~visual) | flags
    t.cc[TermiosCC.VERASE] = erase
    t.oflag |= TermiosOFlag.ONOCR
    d.setTermiosNow(t)
    return d
  }

  // Linux openpty. With ONOCR the final slave CR reaches the master only off column zero.
  test.each([
    { flags: visual, input: "\x01\x7f", echo: "^A" + wipe.repeat(2), kept: "" },
    { flags: visual, input: "é\x01\x7f", echo: "é^A" + wipe.repeat(2) + "\r", kept: "é" },
    { flags: visual, input: "Aé\x7f", echo: "Aé" + wipe + "\r", kept: "A" },
    { flags: visual, input: "é\x7f", echo: "é" + wipe, kept: "" },
    { flags: ECHO | ECHOE, input: "A\x01\x7f", echo: "A\x01\r", kept: "A" },
    { flags: ECHO | ECHOCTL, input: "Ax\x7f", echo: "Ax^?\r", kept: "A" },
    { flags: ECHO, input: "Ax\x7f", echo: "Ax\x7f\r", kept: "A" },
    { flags: ECHOE | ECHOCTL, input: "Ax\x7f", echo: "", kept: "A" },
    { flags: ECHO | ECHOCTL, input: "\x7f", echo: "", kept: "" },
  ])("erase echo and remaining columns %# (flags $flags)", ({ flags, input, echo, kept }) => {
    const d = terminal(flags)
    d.writeMaster(enc.encode(input + "\x04"))
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(kept) })
    d.writeSlave(enc.encode("\r"))
    expect(readAllMaster(d)).toBe(echo)
  })

  test("echoed and written UTF-8 use the same column count for ONOCR", () => {
    const d = terminal(visual)
    const t = d.getTermios()
    d.writeSlave(enc.encode("é\b\r"))
    expect(readAllMaster(d)).toBe("é\b")
    t.iflag &= ~TermiosIFlag.IUTF8
    d.setTermiosNow(t)
    d.writeSlave(enc.encode("é\b\r"))
    expect(readAllMaster(d)).toBe("é\b\r")
    d.writeMaster(enc.encode("é\x7f\x04"))
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: Uint8Array.of(0xc3) })
    d.writeSlave(enc.encode("\r"))
    expect(readAllMaster(d)).toBe("é" + wipe + "\r")
  })

  test("noncanonical DEL keeps its value when echoed as ^?", () => {
    const d = terminal(visual)
    const t = d.getTermios()
    t.lflag &= ~TermiosLFlag.ICANON
    d.setTermiosNow(t)
    d.writeMaster(Uint8Array.of(0x7f))
    expect(readAllMaster(d)).toBe("^?")
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: Uint8Array.of(0x7f) })
  })

  test("literal DEL echoes as ^? and Ctrl-H erases both columns", () => {
    const d = terminal(visual, 0x08)
    d.writeMaster(enc.encode("A\x7f\b\n"))
    expect(readAllMaster(d)).toBe("A^?" + wipe.repeat(2) + "\r\n")
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("A\n") })
  })

  test.each([
    { flags: visual, erase: 0x7f, prefix: "A\x01", echo: wipe.repeat(2), kept: "A" },
    { flags: ECHO | ECHOCTL, erase: 0x7f, prefix: "Ax", echo: "^?", kept: "A" },
    { flags: visual, erase: 0x08, prefix: "A", echo: "^?", kept: "A\x7f" },
  ])(
    "wait for all echo bytes with flags $flags and VERASE $erase",
    ({ flags, erase, prefix, echo, kept }) => {
      const d = terminal(flags, erase)
      d.writeMaster(enc.encode(prefix))
      readAllMaster(d)
      expectAtomicEcho(d, Uint8Array.of(0x7f, 0x04), echo, kept)
    },
  )
})

describe("canonical tab erase", () => {
  // Columns from Linux openpty. A tab reaches the next eight-column stop even at a stop.
  test.each([
    { prompt: "", prefix: "", back: 8 },
    { prompt: ">>> ", prefix: "ab", back: 2 },
    { prompt: "1234567", prefix: "", back: 1 },
    { prompt: "", prefix: "12345678", back: 8 },
    { prompt: "\t", prefix: "a", back: 7 },
    { prompt: ">>> ", prefix: "é\x01", back: 1 },
  ])("tab returns to the starting column %#", ({ prompt, prefix, back }) => {
    const d = openDiscipline()
    d.writeSlave(enc.encode(prompt))
    d.writeMaster(enc.encode(prefix + "\t\x7fZ\n"))
    const displayed = prefix.replace("\x01", "^A")
    expect(readAllMaster(d)).toBe(prompt + displayed + "\t" + "\b".repeat(back) + "Z\r\n")
    expect(d.readSlave(32)).toEqual({
      kind: "data",
      signals: [],
      bytes: enc.encode(prefix + "Z\n"),
    })
  })

  test("successive tab erases use the preceding stop, then the prompt", () => {
    const d = openDiscipline()
    d.writeSlave(enc.encode("abc"))
    d.writeMaster(enc.encode("X\tY\t\x7f\x7f\x7fZ\n"))
    expect(readAllMaster(d)).toBe("abcX\tY\t" + "\b".repeat(7) + "\b \b" + "\b".repeat(4) + "Z\r\n")
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("XZ\n") })
  })

  test("tab erase uses IUTF8 and ECHOCTL at erase time", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("é\x01\t"))
    const t = d.getTermios()
    t.iflag &= ~TermiosIFlag.IUTF8
    t.lflag &= ~TermiosLFlag.ECHOCTL
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("\x7f\n"))
    expect(readAllMaster(d)).toBe("é^A\t" + "\b".repeat(6) + "\r\n")
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("é\x01\n") })
  })

  test("a literal CR at the start of the edit returns the tab origin to zero", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.iflag &= ~TermiosIFlag.ICRNL
    t.lflag &= ~TermiosLFlag.ECHOCTL
    d.setTermiosNow(t)
    d.writeSlave(enc.encode("ppp"))
    d.writeMaster(enc.encode("\r\t\x7fZ\n"))
    expect(readAllMaster(d)).toBe("ppp\r\t" + "\b".repeat(8) + "Z\r\n")
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("\rZ\n") })
  })

  test("output between input and erase preserves the origin until a line break", () => {
    for (const output of ["xy", "\r", "\n"]) {
      const d = openDiscipline()
      d.writeSlave(enc.encode("ppp"))
      d.writeMaster(enc.encode("a\t"))
      d.writeSlave(enc.encode(output))
      readAllMaster(d)
      d.writeMaster(enc.encode("\x7f\x04"))
      expect(readAllMaster(d)).toBe("\b".repeat(output === "xy" ? 4 : 7))
      expect(readAllSlave(d)).toBe("a")
    }
  })

  test("ONOCR sees the column after echoing and erasing tabs", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.oflag |= TermiosOFlag.ONOCR
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("\t\t\x7f"))
    d.writeSlave(enc.encode("\r"))
    expect(readAllMaster(d)).toBe("\t\t" + "\b".repeat(8) + "\r")
    d.writeMaster(enc.encode("\x7f"))
    d.writeSlave(enc.encode("\r"))
    expect(readAllMaster(d)).toBe("\b".repeat(8))
  })

  test("a full-width tab erase waits for all eight output slots", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("\t"))
    expect(readAllMaster(d)).toBe("\t")
    expectAtomicEcho(d, enc.encode("\x7f\x04"), "\b".repeat(8), "")
  })

  test("switching to raw while tab erase waits retains both bytes", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("\t"))
    expect(readAllMaster(d)).toBe("\t")
    const fill = new Uint8Array(TTY_OUTPUT_CAP - 7).fill(0x78)
    expect(d.writeSlave(fill)).toBe(fill.length)
    d.writeMaster(enc.encode("\x7f"))
    const t = d.getTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    d.setTermiosNow(t)
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("\t\x7f") })
    expect(d.pendingOutputBytes).toBe(fill.length)
  })
})

describe("PTY newline echo", () => {
  const { ICRNL, IGNCR, INLCR, ISTRIP } = TermiosIFlag
  const { ECHO, ECHOCTL, ECHONL } = TermiosLFlag
  const { OPOST, ONLCR, OCRNL } = TermiosOFlag
  const control = ECHO | ECHOCTL
  const crlf = OPOST | ONLCR

  function noncanonical(iflag: number, lflag: number, oflag: number) {
    const d = openDiscipline()
    d.setTermiosNow({ ...d.getTermios(), iflag, lflag, oflag })
    return d
  }

  // Linux openpty: literal LF and CR mapped to LF reach the slave alike but echo differently.
  test.each([
    { iflag: ICRNL, lflag: control, oflag: crlf, slave: "\n\n", echo: "^J\r\n" },
    { iflag: ICRNL, lflag: control, oflag: 0, slave: "\n\n", echo: "^J\n" },
    { iflag: INLCR, lflag: control, oflag: crlf, slave: "\r\r", echo: "^M^M" },
    { iflag: ICRNL | INLCR, lflag: control, oflag: crlf, slave: "\r\n", echo: "^M\r\n" },
    { iflag: IGNCR | ICRNL, lflag: control, oflag: crlf, slave: "\n", echo: "^J" },
    { iflag: 0, lflag: ECHO, oflag: crlf, slave: "\n\r", echo: "\r\n\r" },
    { iflag: 0, lflag: ECHO, oflag: OPOST | OCRNL, slave: "\n\r", echo: "\n\n" },
    { iflag: 0, lflag: ECHOCTL | ECHONL, oflag: crlf, slave: "\n\r", echo: "" },
  ])("noncanonical input and output mapping %#", ({ iflag, lflag, oflag, slave, echo }) => {
    const d = noncanonical(iflag, lflag, oflag)
    d.writeMaster(enc.encode("\n\r"))
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(slave) })
    expect(readAllMaster(d)).toBe(echo)
  })

  test("strip the high bit before distinguishing LF from a mapped CR", () => {
    const d = noncanonical(ISTRIP | ICRNL, control, crlf)
    d.writeMaster(Uint8Array.of(0x8a, 0x8d))
    expect(readAllMaster(d)).toBe("^J\r\n")
    expect(d.readSlave(2)).toEqual({ kind: "data", signals: [], bytes: enc.encode("\n\n") })
  })

  test.each([
    { iflag: ICRNL, input: "\n", slave: "\n", echo: "^J" },
    { iflag: INLCR, input: "\n", slave: "\r", echo: "^M" },
    { iflag: ICRNL, input: "\r", slave: "\n", echo: "\r\n" },
  ])("a two-byte newline echo waits for both slots %#", ({ iflag, input, slave, echo }) => {
    const d = noncanonical(iflag, control, crlf)
    expectAtomicEcho(d, enc.encode(input), echo, slave)
  })

  test.each([
    { iflag: 0, input: "\r" },
    { iflag: INLCR, input: "\n" },
  ])("CR as canonical data echoes and erases without ending the record %#", ({ iflag, input }) => {
    for (const caret of [true, false]) {
      const d = openDiscipline()
      const t = d.getTermios()
      if (!caret) t.lflag &= ~ECHOCTL
      d.setTermiosNow({ ...t, iflag })
      d.writeMaster(enc.encode("A" + input))
      expect(d.readSlave(32)).toEqual({ kind: "would-block" })
      expect(readAllMaster(d)).toBe(caret ? "A^M" : "A\r")
      d.writeMaster(enc.encode("\x7fB\x04C" + input + "D\x04"))
      expect(readAllMaster(d)).toBe(caret ? "\b \b\b \bBC^MD" : "BC\rD")
      for (const line of ["AB", "C\rD"]) {
        expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(line) })
      }
    }
  })

  test("a retained CR and its two-column erase each wait for their entire echo", () => {
    const d = openDiscipline()
    d.setTermiosNow({ ...d.getTermios(), iflag: INLCR })
    expectAtomicEcho(d, enc.encode("\r\x04"), "^M", "\r")
    d.writeMaster(enc.encode("A\n"))
    expect(readAllMaster(d)).toBe("A^M")
    expectAtomicEcho(d, enc.encode("\x7f\x04"), "\b \b\b \b", "A")
  })

  test("canonical LF and mapped CR still end separate records and honor ECHONL", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag = (t.lflag | ECHONL) & ~ECHO
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("a\nb\r"))
    expect(readAllMaster(d)).toBe("\r\n\r\n")
    for (const line of ["a\n", "b\n"]) {
      expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(line) })
    }
  })
})

describe("TTY line discipline — canonical mode, EOF, FIONREAD, and caps", () => {
  test("canonical line editing (VERASE, VKILL, ICRNL, ECHO, ONLCR)", () => {
    const d = openDiscipline()
    const w = d.writeMaster(enc.encode("helx\x7flo\r"))
    expect(w.consumed).toBe(8)
    expect(w.signals).toEqual([])

    const r = d.readSlave(64)
    expect(r.kind).toBe("data")
    if (r.kind === "data") expect(dec.decode(r.bytes)).toBe("hello\n")
    expect(readAllMaster(d)).toBe("helx\b \blo\r\n")

    // VKILL (^U) erases current line
    d.writeMaster(enc.encode("abc\x15ok\n"))
    const r2 = d.readSlave(64)
    expect(r2.kind).toBe("data")
    if (r2.kind === "data") expect(dec.decode(r2.bytes)).toBe("ok\n")
  })

  test.each([
    { erase: 0x7f, line: "Aé\bC#D\0\n" },
    { erase: 0x08, line: "AB\x7fC#D\0\n" },
    { erase: 0x23, line: "Aé\bB\x7fD\0\n" },
    { erase: POSIX_VDISABLE, line: "Aé\bB\x7fC#D\0\n" },
  ])("only the configured VERASE edits a canonical line ($erase)", ({ erase, line }) => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.cc[TermiosCC.VERASE] = erase
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)
    d.writeMaster(enc.encode("p\x04q\nAé\bB\x7fC#D\0\n"))
    for (const record of ["p", "q\n", line]) {
      expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(record) })
    }
  })

  // Linux openpty with ICANON and VERASE=DEL. Compare bytes even for malformed input.
  const eraseCases = [
    { label: "ASCII", utf8: true, bytes: [0x41, 0x78], kept: [0x41] },
    { label: "UTF-8", utf8: true, bytes: [0x41, 0xc3, 0xa9], kept: [0x41] },
    { label: "byte mode", utf8: false, bytes: [0x41, 0xc3, 0xa9], kept: [0x41, 0xc3] },
    { label: "incomplete", utf8: true, bytes: [0x41, 0xe2, 0x82], kept: [0x41] },
    { label: "orphan bytes", utf8: true, bytes: [0x80, 0xbf], kept: [0x80, 0xbf] },
    { label: "invalid suffix", utf8: true, bytes: [0x41, 0x80, 0xbf], kept: [] },
  ]
  test.each(eraseCases)(
    "VERASE respects the current line and IUTF8 ($label)",
    ({ utf8, bytes, kept }) => {
      const d = openDiscipline()
      const t = d.getTermios()
      if (utf8) t.iflag |= TermiosIFlag.IUTF8
      else t.iflag &= ~TermiosIFlag.IUTF8
      d.setTermiosNow(t)
      d.writeMaster(Uint8Array.from(bytes.concat(0x7f, 0x0a)))
      const erase = kept.length === bytes.length ? [] : [0x08, 0x20, 0x08]
      expect(d.readMaster(32)).toEqual({
        kind: "data",
        signals: [],
        bytes: Uint8Array.from(bytes.concat(erase, 13, 10)),
      })
      expect(d.readSlave(32)).toEqual({
        kind: "data",
        signals: [],
        bytes: Uint8Array.from(kept.concat(0x0a)),
      })
    },
  )

  test("a split UTF-8 erase preserves nonempty VEOF and newline boundaries", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)
    d.writeMaster(Uint8Array.of(0x61, 0x04, 0x62, 0x0a, 0x63, 0xe2))
    d.writeMaster(Uint8Array.of(0x82, 0xac, 0x7f, 0x04, 0x64, 0x0a))
    for (const line of ["a", "b\n", "c", "d\n"]) {
      expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode(line) })
    }
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(32)).toEqual({ kind: "would-block" })
  })

  test("VERASE commits the edit only when the whole erase echo fits", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("A😀"))
    expect(readAllMaster(d)).toBe("A😀")
    const fill = new Uint8Array(TTY_OUTPUT_CAP - 2).fill(0x78)
    expect(d.writeSlave(fill)).toBe(fill.length)
    expect(d.writeMaster(Uint8Array.of(0x7f, 0x04)).consumed).toBe(2)
    expect(d.pendingOutputBytes).toBe(fill.length)
    expect(d.readSlave(32)).toEqual({ kind: "would-block" })
    expect(d.readMaster(1)).toEqual({ kind: "data", signals: [], bytes: Uint8Array.of(0x78) })
    expect(d.pendingOutputBytes).toBe(TTY_OUTPUT_CAP)
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes: enc.encode("A") })
    expect(readAllMaster(d)).toBe("x".repeat(fill.length - 1) + "\b \b")
  })

  test("noncanonical input keeps both the UTF-8 bytes and VERASE", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    d.setTermiosNow(t)
    const bytes = Uint8Array.of(0x41, 0xc3, 0xa9, 0x08, 0x7f, 0x0a)
    d.writeMaster(bytes)
    expect(d.readSlave(32)).toEqual({ kind: "data", signals: [], bytes })
  })

  test("partial line reads by two readers stay within head record without crossing lines", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("abcdef\n1234\n"))

    const r1 = d.readSlave(3)
    expect(r1.kind).toBe("data")
    if (r1.kind === "data") expect(dec.decode(r1.bytes)).toBe("abc")

    const r2 = d.readSlave(10)
    expect(r2.kind).toBe("data")
    if (r2.kind === "data") expect(dec.decode(r2.bytes)).toBe("def\n")

    const r3 = d.readSlave(10)
    expect(r3.kind).toBe("data")
    if (r3.kind === "data") expect(dec.decode(r3.bytes)).toBe("1234\n")
  })

  test("K8 EOF-only poll, zero-length read non-consumption, and ordered VEOF between lines", () => {
    const d = openDiscipline()
    d.writeMaster(enc.encode("line1\n\x04line2\n"))

    // FIONREAD sums all line bytes skipping the EOF record
    expect(d.fionreadBytes).toBe("line1\n".length + "line2\n".length)

    const first = d.readSlave(64)
    expect(first.kind).toBe("data")
    if (first.kind === "data") expect(dec.decode(first.bytes)).toBe("line1\n")

    // Now the EOF record is at the head of the readable queue.
    const rd = d.slaveReadiness()
    expect(rd.readable).toBe(true)
    expect(rd.hangup).toBe(false)
    expect(d.fionreadBytes).toBe("line2\n".length)

    // Zero-length read returns 0 BEFORE inspecting or consuming the EOF record!
    const zero = d.readSlave(0)
    expect(zero.kind).toBe("data")
    if (zero.kind === "data") expect(zero.bytes.byteLength).toBe(0)

    // The EOF record is still at head and consumed by the next nonzero read (0 bytes)!
    const eof = d.readSlave(64)
    expect(eof).toEqual({ kind: "data", bytes: new Uint8Array(0), signals: [] })

    const second = d.readSlave(64)
    expect(second.kind).toBe("data")
    if (second.kind === "data") expect(dec.decode(second.bytes)).toBe("line2\n")
  })

  test("standalone EOF-only queue reports readable with nbytes=0 and preserves EOF across read(0)", () => {
    const d = openDiscipline()
    d.writeMaster(new Uint8Array([0x04]))

    const rd = d.slaveReadiness()
    expect(rd.readable).toBe(true)
    expect(rd.nbytes).toBe(0)
    expect(rd.hangup).toBe(false)

    const zero = d.readSlave(0)
    expect(zero.kind).toBe("data")
    if (zero.kind === "data") expect(zero.bytes.byteLength).toBe(0)
    expect(d.slaveReadiness().readable).toBe(true)

    expect(d.readSlave(8)).toEqual({ kind: "data", bytes: new Uint8Array(0), signals: [] })
    expect(d.slaveReadiness().readable).toBe(false)
    expect(d.readSlave(8)).toEqual({ kind: "would-block" })
  })

  test("MAX_CANON does not flush early before terminator and preserves trailing newline with IMAXBEL", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.iflag |= TermiosIFlag.IMAXBEL
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)

    const flood = new Uint8Array(TTY_MAX_CANON_LINE + 50).fill(0x61) // 'a' * 4146
    d.writeMaster(flood)
    expect(d.readSlave(64)).toEqual({ kind: "would-block" })
    // IMAXBEL emitted BEL (\x07) into output queue
    expect(readAllMaster(d)).toContain("\x07")

    d.writeMaster(enc.encode("\n"))
    const line = d.readSlave(TTY_MAX_CANON_LINE)
    expect(line.kind).toBe("data")
    if (line.kind === "data") {
      expect(line.bytes.byteLength).toBe(TTY_MAX_CANON_LINE)
      expect(line.bytes[TTY_MAX_CANON_LINE - 1]).toBe(0x0a)
    }
  })

  test("ICANON -> raw -> ICANON at full 4096 record cap never drops bytes or exceeds cap", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)

    const newlines = new Uint8Array(TTY_MAX_CANON_RECORDS - 1).fill(0x0a)
    expect(d.writeMaster(newlines).consumed).toBe(TTY_MAX_CANON_RECORDS - 1)
    expect(d.writeMaster(enc.encode("tail")).consumed).toBe(4)

    // Disable ICANON -> flushes "tail" into record 4096
    const raw = d.getTermios()
    raw.lflag &= ~TermiosLFlag.ICANON
    d.setTermiosNow(raw)

    // Re-enable ICANON -> queue is at 4096 records; new line stays in ingress until drained
    const canon = d.getTermios()
    canon.lflag |= TermiosLFlag.ICANON
    d.setTermiosNow(canon)
    d.writeMaster(enc.encode("z\n"))
    expect(d.fionreadBytes).toBe(TTY_MAX_CANON_RECORDS - 1 + 4)

    // Drain everything; "tail" and "z\n" both arrive intact in order
    let collected = ""
    for (let i = 0; i < TTY_MAX_CANON_RECORDS + 5; i++) {
      const r = d.readSlave(64)
      if (r.kind !== "data" || r.bytes.byteLength === 0) break
      collected += dec.decode(r.bytes)
    }
    expect(collected.endsWith("tailz\n")).toBe(true)
  })
})

describe("TTY line discipline — strict byte-order ingress, OPOST, raw VMIN/VTIME, and flush", () => {
  test("control byte behind blocked echo output never skips ahead to fire ISIG early", () => {
    const d = openDiscipline()
    // Fill output queue completely so ECHO cannot emit even 1 byte
    const filler = new Uint8Array(TTY_OUTPUT_CAP).fill(0x58)
    expect(d.writeSlave(filler)).toBe(TTY_OUTPUT_CAP)

    // Master writes "a\n" followed by ^C. Because ECHO needs output space for 'a',
    // drainIngress must stop BEFORE consuming ^C!
    const w = d.writeMaster(new Uint8Array([0x61, 0x0a, 0x03]))
    expect(w.consumed).toBe(3)
    expect(w.signals).toEqual([])
    expect(d.readSlave(16)).toEqual({ kind: "would-block" })

    // Drain only 1 byte of output -> 'a' echoes, still not enough for '\r\n' on '\n', so ^C STILL has not fired!
    const one = d.readMaster(1)
    expect(one.kind).toBe("data")
    if (one.kind === "data") expect(one.signals).toEqual([])

    // Drain the rest of output -> '\n' echoes and commits "a\n", THEN ^C fires SIGINT!
    const rest = d.readMaster(TTY_OUTPUT_CAP + 16)
    expect(rest.kind).toBe("data")
    if (rest.kind === "data") expect(rest.signals).toEqual([Signal.SIGINT])
    expect(d.readSlave(16)).toEqual({ kind: "would-block" }) // NOFLSH is clear -> ^C flushed "a\n"
  })

  test("mode change with outstanding ingress re-processes buffered ingress under new mode", () => {
    const d = openDiscipline()
    // Block echo by filling output queue
    d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP).fill(0x41))
    d.writeMaster(enc.encode("hi\x03"))
    expect(d.slaveReadiness().readable).toBe(false)

    // Turn off ECHO, ICANON, and ISIG -> ingress drains immediately as raw bytes including 0x03!
    const raw = d.getTermios()
    raw.lflag &= ~(TermiosLFlag.ECHO | TermiosLFlag.ICANON | TermiosLFlag.ISIG)
    const signals = d.setTermiosNow(raw)
    expect(signals).toEqual([])
    const res = d.readSlave(16)
    expect(res.kind).toBe("data")
    if (res.kind === "data") expect(Array.from(res.bytes)).toEqual([0x68, 0x69, 0x03])
  })

  test("VSUSP defaults to 0x1a (^Z), delivers SIGTSTP with ISIG, and can be disabled with POSIX_VDISABLE", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    expect(t.cc[TermiosCC.VSUSP]).toBe(0x1a)

    const w = d.writeMaster(new Uint8Array([0x1a]))
    expect(w.signals).toEqual([Signal.SIGTSTP])
    expect(readAllMaster(d)).toBe("^Z")
    expect(d.readSlave(16)).toEqual({ kind: "would-block" })

    // Setting VSUSP to POSIX_VDISABLE (0) disables Ctrl-Z and passes 0x1a through.
    t.cc[TermiosCC.VSUSP] = POSIX_VDISABLE
    d.setTermiosNow(t)
    expect(d.getTermios().cc[TermiosCC.VSUSP]).toBe(POSIX_VDISABLE)

    const w2 = d.writeMaster(new Uint8Array([0x1a, 0x0a]))
    expect(w2.signals).toEqual([])
    const res = d.readSlave(16)
    expect(res.kind).toBe("data")
    if (res.kind === "data") expect(Array.from(res.bytes)).toEqual([0x1a, 0x0a])
  })

  test("OPOST: ONLCR never tears CRLF, ONOCR skips CR at col 0, OCRNL and ONLRET track column", () => {
    const d = openDiscipline()
    // Fill output queue leaving exactly 1 byte free
    expect(d.writeSlave(new Uint8Array(TTY_OUTPUT_CAP - 1).fill(0x61))).toBe(TTY_OUTPUT_CAP - 1)
    // Writing "\n" with ONLCR needs 2 bytes (\r\n), so it must NOT emit a torn '\r'!
    expect(d.writeSlave(enc.encode("\n"))).toBe(0)
    // Free 1 more byte (2 bytes total) -> "\r\n" writes atomically
    expect(d.readMaster(1).kind).toBe("data")
    expect(d.writeSlave(enc.encode("\n"))).toBe(1)
    const drained = readAllMaster(d)
    expect(drained.endsWith("\r\n")).toBe(true)

    // ONOCR skips '\r' at column 0, emits '\r' at column > 0
    const t = d.getTermios()
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.ONOCR
    d.setTermiosNow(t)
    expect(d.writeSlave(enc.encode("\rA\r"))).toBe(3)
    expect(readAllMaster(d)).toBe("A\r")

    // OCRNL translates '\r' -> '\n' and resets col; ONLRET resets col on '\n'
    t.oflag = TermiosOFlag.OPOST | TermiosOFlag.OCRNL | TermiosOFlag.ONOCR | TermiosOFlag.ONLRET
    d.setTermiosNow(t)
    expect(d.writeSlave(enc.encode("X\r\r"))).toBe(3)
    expect(readAllMaster(d)).toBe("X\n")
  })

  test("raw mode VMIN/VTIME matrix: (0,0), (N,0), (0,T), (N,T)", () => {
    const d = openDiscipline()
    const setRaw = (vmin: number, vtime: number) => {
      const t = d.getTermios()
      t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
      t.cc[TermiosCC.VMIN] = vmin
      t.cc[TermiosCC.VTIME] = vtime
      d.setTermiosNow(t)
    }

    // Case 1: VMIN=0, VTIME=0 -> returns 0 immediately on empty, or data if present
    setRaw(0, 0)
    expect(d.readSlave(8, false, false)).toEqual({
      kind: "data",
      bytes: new Uint8Array(0),
      signals: [],
    })
    d.writeMaster(enc.encode("ab"))
    expect(readAllSlave(d)).toBe("ab")

    // Case 2: VMIN=3, VTIME=0 -> blocks until min(VMIN, maxBytes) bytes available
    setRaw(3, 0)
    d.writeMaster(enc.encode("xy"))
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" })
    // If caller asks for only 2 bytes, min(3, 2) = 2 is satisfied!
    const two = d.readSlave(2, false, false)
    expect(two.kind).toBe("data")
    if (two.kind === "data") expect(dec.decode(two.bytes)).toBe("xy")

    // Case 3: VMIN=0, VTIME=2 -> blocks when empty until timerExpired, returns 0 bytes on timeout
    setRaw(0, 2)
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" })
    expect(d.readSlave(8, true, false)).toEqual({
      kind: "data",
      bytes: new Uint8Array(0),
      signals: [],
    })

    // Case 4: VMIN=4, VTIME=2 -> blocks with 2 bytes until timerExpired, then returns those 2 bytes
    setRaw(4, 2)
    d.writeMaster(enc.encode("pq"))
    expect(d.readSlave(8, false, false)).toEqual({ kind: "would-block" })
    const timed = d.readSlave(8, true, false)
    expect(timed.kind).toBe("data")
    if (timed.kind === "data") expect(dec.decode(timed.bytes)).toBe("pq")
  })

  test("TCFLSH selectors and hangup semantics on master/slave close", () => {
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)

    d.writeMaster(enc.encode("in\n"))
    d.writeSlave(enc.encode("out"))
    d.flush(TtyFlushSelector.TCIFLUSH)
    expect(d.fionreadBytes).toBe(0)
    expect(d.pendingOutputBytes).toBe(3)

    d.writeMaster(enc.encode("in2\n"))
    d.flush(TtyFlushSelector.TCOFLUSH)
    expect(d.pendingOutputBytes).toBe(0)
    expect(d.fionreadBytes).toBe(4)

    d.writeSlave(enc.encode("out2"))
    d.flush(TtyFlushSelector.TCIOFLUSH)
    expect(d.fionreadBytes).toBe(0)
    expect(d.pendingOutputBytes).toBe(0)

    // Master close hangs the slave up: a new read ends with 0 bytes, a read parked across the
    // close takes a queued record, the discard drops the rest so a parked read then fails EIO,
    // and a slave write is -1 (EIO).
    d.writeMaster(enc.encode("last\nrest\n"))
    d.onMasterClose()
    expect(d.slaveReadiness().hangup).toBe(true)
    expect(d.readSlave(16)).toEqual({ kind: "data", bytes: new Uint8Array(0), signals: [] })
    const parked = d.readHungUpSlave(16)
    expect(parked.kind).toBe("data")
    if (parked.kind === "data") expect(dec.decode(parked.bytes)).toBe("last\n")
    d.discardSlaveInput()
    expect(d.fionreadBytes).toBe(0)
    expect(d.readHungUpSlave(16)).toEqual({ kind: "eio" })
    expect(d.writeSlave(enc.encode("x"))).toBe(-1)

    // Verify ingress cap is respected in raw mode
    const d2 = openDiscipline()
    const raw = d2.getTermios()
    raw.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    d2.setTermiosNow(raw)
    d2.writeMaster(new Uint8Array(TTY_MASTER_INGRESS_CAP).fill(0x61))
    // Fill readable queue (64 KiB) + ingress (64 KiB) -> next write consumes 0
    d2.writeMaster(new Uint8Array(TTY_MASTER_INGRESS_CAP).fill(0x61))
    expect(d2.writeMaster(new Uint8Array(1024).fill(0x61)).consumed).toBe(0)
  })

  test("ICANON -> raw at full 4096 EOF-record cap and 64 KiB byte cap preserves edit bytes and order", () => {
    // Case A: 4096 EOF records + 1 edited byte -> switching to raw strips EOF records and keeps edited byte
    const d = openDiscipline()
    const t = d.getTermios()
    t.lflag &= ~TermiosLFlag.ECHO
    d.setTermiosNow(t)
    const eofs = new Uint8Array(TTY_MAX_CANON_RECORDS).fill(0x04)
    expect(d.writeMaster(eofs).consumed).toBe(TTY_MAX_CANON_RECORDS)
    expect(d.readableCount).toBe(TTY_MAX_CANON_RECORDS)
    expect(d.writeMaster(enc.encode("Q")).consumed).toBe(1)

    const raw = d.getTermios()
    raw.lflag &= ~TermiosLFlag.ICANON
    d.setTermiosNow(raw)
    const res = d.readSlave(16)
    expect(res.kind).toBe("data")
    if (res.kind === "data") expect(dec.decode(res.bytes)).toBe("Q")

    // Case B: 64 KiB readable byte cap full + edited byte + newer ingress -> strict FIFO order preserved
    const d2 = openDiscipline()
    const t2 = d2.getTermios()
    t2.lflag &= ~TermiosLFlag.ECHO
    d2.setTermiosNow(t2)
    // Fill 64 KiB readable bytes with 16 x 4096-byte canonical lines
    const line = new Uint8Array(4096).fill(0x41)
    line[4095] = 0x0a
    for (let i = 0; i < 16; i++) expect(d2.writeMaster(line).consumed).toBe(4096)
    expect(d2.fionreadBytes).toBe(65_536)
    // Edit byte "E" sits in canonLine; switch to raw while readableBytes === 65536
    expect(d2.writeMaster(enc.encode("E")).consumed).toBe(1)
    const raw2 = d2.getTermios()
    raw2.lflag &= ~TermiosLFlag.ICANON
    d2.setTermiosNow(raw2)
    // Newer raw byte "N" arrives in masterIngress while canonLine "E" is waiting for byte credit
    expect(d2.writeMaster(enc.encode("N")).consumed).toBe(1)

    // Drain all 65536 'A'/\n bytes, then verify "E" arrives STRICTLY before "N"
    let drained = 0
    while (drained < 65_536) {
      const r = d2.readSlave(4096)
      expect(r.kind).toBe("data")
      if (r.kind === "data") drained += r.bytes.byteLength
    }
    const tail = d2.readSlave(16)
    expect(tail.kind).toBe("data")
    if (tail.kind === "data") expect(dec.decode(tail.bytes)).toBe("EN")
  })

  test("master stays writable without a slave, as on Linux, and setWinsize detects pixel-only changes", () => {
    const d = new TtyDiscipline()
    // Never opened slave -> no hangup; the master's input still takes writes
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: false })

    // Open slave -> still writable
    d.hadSlave = true
    d.slaveHolds = 1
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: false })

    // Last slave closes -> master reports hangup and stays writable
    d.slaveHolds = 0
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: true })

    // Reopen slave -> clears hangup and restores writable=true
    d.slaveHolds = 1
    expect(d.masterReadiness()).toMatchObject({ writable: true, hangup: false })

    // Pixel-only winsize change returns true
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 0, ypixel: 0 })).toBe(false)
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 0 })).toBe(true)
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 600 })).toBe(true)
    expect(d.setWinsize({ rows: 24, cols: 80, xpixel: 800, ypixel: 600 })).toBe(false)
  })

  test("a write goes in whole only when there is room for its longest output, or it fails at once", () => {
    const d = openDiscipline()
    const half = TTY_OUTPUT_CAP / 2
    expect(d.takesWhole(TtyRole.SLAVE, half)).toBe(true)
    expect(d.takesWhole(TtyRole.SLAVE, half + 1)).toBe(false)
    expect(d.slaveWriteRoom).toBe(half)
    expect(d.writeSlave(new Uint8Array(half).fill(0x0a))).toBe(half)
    expect(d.takesWhole(TtyRole.SLAVE, 1)).toBe(false)
    readAllMaster(d)

    const termios = d.getTermios()
    termios.oflag &= ~TermiosOFlag.OPOST
    termios.iflag |= TermiosIFlag.IXON
    d.setTermiosNow(termios)
    expect(d.takesWhole(TtyRole.SLAVE, TTY_OUTPUT_CAP)).toBe(true)
    expect(d.takesWhole(TtyRole.SLAVE, TTY_OUTPUT_CAP + 1)).toBe(false)
    expect(d.slaveWriteRoom).toBe(TTY_OUTPUT_CAP)

    expect(d.takesWhole(TtyRole.MASTER, TTY_MASTER_INGRESS_CAP)).toBe(true)
    expect(d.takesWhole(TtyRole.MASTER, TTY_MASTER_INGRESS_CAP + 1)).toBe(false)

    // A stopped terminal takes no output until it starts again.
    d.writeMaster(enc.encode("\x13"))
    expect(d.takesWhole(TtyRole.SLAVE, 1)).toBe(false)
    d.writeMaster(enc.encode("\x11"))
    expect(d.takesWhole(TtyRole.SLAVE, 1)).toBe(true)

    d.writeMaster(enc.encode("\x13"))
    d.onMasterClose()
    expect(d.takesWhole(TtyRole.SLAVE, 1)).toBe(true)
    expect(d.writeSlave(enc.encode("x"))).toBe(-1)
  })

  test("a slave read never waits only in raw mode with VMIN and VTIME 0", () => {
    const d = openDiscipline()
    const neverWaits = (canonical: boolean, vmin: number, vtime: number) => {
      const termios = d.getTermios()
      if (canonical) termios.lflag |= TermiosLFlag.ICANON
      else termios.lflag &= ~TermiosLFlag.ICANON
      termios.cc[TermiosCC.VMIN] = vmin
      termios.cc[TermiosCC.VTIME] = vtime
      d.setTermiosNow(termios)
      return d.slaveReadsNeverWait
    }
    expect(neverWaits(false, 0, 0)).toBe(true)
    expect(neverWaits(false, 0, 1)).toBe(false)
    expect(neverWaits(false, 1, 0)).toBe(false)
    expect(neverWaits(true, 0, 0)).toBe(false)
  })
})
