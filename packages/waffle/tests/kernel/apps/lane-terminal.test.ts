/** Requests to a terminal that come from behind a lane. Some name a place in the program's memory, and others only have a number. */
import { afterEach, expect, test } from "bun:test"
import { Errno, Signal, signaled } from "../../../kernel/tables/layout.ts"
import { FlowCall, Flush, Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build } from "../worker/module.ts"
import { closeLanes, HANG_MS, type Played, played as playedLane } from "./lane-played.ts"

const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const imported = (module: string, name: string, count: number) => ({
  module,
  name,
  params: Array.from({ length: count }, () => I32),
  results: [I32],
})
/** Both ends of a lane count its calls by what the file imports, so it has these although this thread makes them. */
const PROGRAM = build({
  imports: [
    imported(WASI, "fd_close", 1),
    imported(WASI, "fd_write", 4),
    imported(PROC, "tty_ioctl", 3),
    imported(PROC, "tty_openpt", 2),
  ],
  functions: [{ code: [], export: "_start" }],
})
const PAGE_BYTES = 65536
/** Places in the program's memory. */
const [OUT, LIST, TEXT] = [64, 72, 128]
const WINSIZE_BYTES = 8
const [ROWS, COLUMNS] = [7, 70]

afterEach(closeLanes)

/** The calls of a program, with the results that it gets. */
class Program {
  readonly guest: Played["guest"]
  private readonly call: Played["call"]
  constructor({ guest, call }: Played) {
    this.guest = guest
    this.call = call
  }
  /** The engine gives an import its numbers with a sign. */
  ioctl(fd: number, request: Ioctl, argument: number): number {
    return this.call(PROC, "tty_ioctl", fd, request | 0, argument)
  }
  close(fd: number): number {
    return this.call(WASI, "fd_close", fd)
  }
  write(fd: number, text: string): number {
    const { bytes, view } = this.guest
    bytes.set(new TextEncoder().encode(text), TEXT)
    view.setUint32(LIST, TEXT, true)
    view.setUint32(LIST + 4, text.length, true)
    return this.call(WASI, "fd_write", fd, LIST, 1, OUT)
  }
  /** How many bytes wait there. */
  waiting(fd: number): number {
    expect(this.ioctl(fd, Ioctl.FIONREAD, OUT)).toBe(0)
    return this.guest.view.getUint32(OUT, true)
  }
  /** As `openpty` of the C library does it. */
  openpty(): readonly [master: number, end: number] {
    const { view } = this.guest
    expect(this.call(PROC, "tty_openpt", PtyFlag.NOCTTY, OUT)).toBe(0)
    const master = view.getUint32(OUT, true)
    view.setUint32(OUT, 0, true)
    expect(this.ioctl(master, Ioctl.TIOCSPTLCK, OUT)).toBe(0)
    const end = this.ioctl(master, Ioctl.TIOCGPTPEER, PtyFlag.NOCTTY)
    expect(end).toBeGreaterThan(master)
    return [master, end]
  }
}
const played = (run: (program: Program) => void, status?: number): Promise<void> =>
  playedLane(PROGRAM, (own) => run(new Program(own)), status)

test(
  "openpty gives the leader of a session no terminal, so its end hangs nobody up",
  () =>
    played((program) => {
      const [master, end] = program.openpty()
      expect(program.ioctl(end, Ioctl.TIOCGSID, OUT)).toBe(-Errno.NOTTY)
      // It is open to write too.
      expect(program.write(end, "x")).toBe(0)
      expect(program.waiting(master)).toBe(1)
      expect(program.close(master)).toBe(0)
    }),
  HANG_MS,
)
test(
  "a leader that opens the other end without O_NOCTTY has it as its terminal, and is hung up with it",
  () =>
    played((program) => {
      const [master, end] = program.openpty()
      expect(program.close(end)).toBe(0)
      const other = program.ioctl(master, Ioctl.TIOCGPTPEER, 0)
      expect(program.ioctl(other, Ioctl.TIOCGSID, OUT)).toBe(0)
      program.close(master)
    }, signaled(Signal.HUP)),
  HANG_MS,
)
test(
  "tcflush throws away what it is told to",
  () =>
    played((program) => {
      const [master, end] = program.openpty()
      const flush = (what: number): number => program.ioctl(end, Ioctl.TCFLSH, what)
      expect(program.write(end, "x")).toBe(0)
      expect(flush(Flush.INPUT)).toBe(0)
      expect(program.waiting(master)).toBe(1)
      expect(flush(Flush.OUTPUT)).toBe(0)
      expect(program.waiting(master)).toBe(0)
      expect(program.write(end, "x")).toBe(0)
      expect(flush(Flush.BOTH)).toBe(0)
      expect(program.waiting(master)).toBe(0)
      expect(flush(Flush.BOTH + 1)).toBe(-Errno.INVAL)
    }),
  HANG_MS,
)
test(
  "tcflow stops and starts what it is told to",
  () =>
    played((program) => {
      const [master, end] = program.openpty()
      const flow = (what: number): number => program.ioctl(end, Ioctl.TCXONC, what)
      expect(flow(FlowCall.STOP)).toBe(0)
      expect(flow(FlowCall.START)).toBe(0)
      expect(program.write(end, "x")).toBe(0)
      expect(program.waiting(master)).toBe(1)
      // Each sends one key to the other side.
      expect(flow(FlowCall.SEND_STOP)).toBe(0)
      expect(flow(FlowCall.SEND_START)).toBe(0)
      expect(program.waiting(master)).toBe(3)
      expect(flow(FlowCall.SEND_START + 1)).toBe(-Errno.INVAL)
    }),
  HANG_MS,
)
test(
  "the size of a window may be at the very end of the memory",
  () =>
    played((program) => {
      const [master, end] = program.openpty()
      const { view } = program.guest
      const last = PAGE_BYTES - WINSIZE_BYTES
      view.setUint16(last, ROWS, true)
      view.setUint16(last + 2, COLUMNS, true)
      expect(program.ioctl(master, Ioctl.TIOCSWINSZ, last)).toBe(0)
      program.guest.bytes.fill(0, last)
      expect(program.ioctl(end, Ioctl.TIOCGWINSZ, last)).toBe(0)
      expect([view.getUint16(last, true), view.getUint16(last + 2, true)]).toEqual([ROWS, COLUMNS])
      expect(program.ioctl(end, Ioctl.TIOCGWINSZ, last + 1)).toBe(-Errno.FAULT)
    }),
  HANG_MS,
)
