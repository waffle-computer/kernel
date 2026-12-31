/**
 * A write to a file with `O_SYNC` or the like is over when the disk has answered. It is made once, however often its program wakes
 * before that, and whatever ends it, the next call has nothing of it.
 *
 * `core/waiting.ts` has the same for a program that is alone in its memory, with what the call says and how often it waits. This
 * has programs with threads as well, a pipe that is written next, and a write that is cut off. `core/lane-calls.ts` has writes behind
 * a lane that end by themselves.
 */
import { afterAll, expect, test } from "bun:test"
import { endLeft } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import {
  EFAULT,
  EINTR,
  FdFlag,
  Open,
  RIGHT_WRITE,
  SignalMode,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Access, P, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { Head } from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"

import { isInRust } from "../core/files.ts"
import { Asleep, BUFFER, isLeft, JUMP, Program, threadsMemory } from "../core/program.ts"
import { childOf, secondThread } from "../core/relatives.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, broken } from "../world.ts"

await chooseForFile(afterAll)
/** With the core in TypeScript `abi/saved-writes.test.ts` has these cases. */
const inRust = test.skipIf(!isInRust())

/** It needs the core in Rust as soon as it is loaded. */
const behind = isInRust() ? await import("../core/behind-lanes.ts") : undefined

const PAGES = 4
const LENGTH = 100
/** More than one step moves, into pages of its own. */
const LONG = 20_000
const PIPE_BYTES = 65536
const [SAVED, PLAIN] = ["/open/saved", "/open/plain"]
const STRANGE = 0xf0
/** What a dispatcher answers after a handler without `SA_RESTART`. */
const RAN = 1

const payload = (bytes: number, from = 0): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, i) => 1 + (((from + i) * 7 + ((from + i) >> 8)) % 200))
/** Says where they part, because thousands of numbers tell nobody anything. */
function expectBytes(what: string, got: Uint8Array, want: Uint8Array): void {
  const parts = want.findIndex((byte, i) => got[i] !== byte)
  expect({ what, bytes: got.length, parts }).toEqual({ what, bytes: want.length, parts: -1 })
}

type Write = (scene: Scene, fd: number, place: number) => number | undefined
/** The second one says where, so it leaves the position of the file. */
const WRITES: Readonly<Record<string, Write>> = {
  fd_write: ({ program }, fd) => program.write(fd),
  fd_pwrite: ({ program }, fd, place) => program.writeAt(fd, place),
}

/** One program, a disk that answers when the test says so, and a pipe. */
class Scene {
  /** The system of the lanes has a disk. This program is not behind one. */
  readonly h = new behind!.Lanes(true).h
  readonly program: Program
  readonly reads: number
  readonly writes: number
  /** The calls that Rust has left to TypeScript. */
  readonly missed: string[] = []
  private readonly reader: Program
  private next = 0
  constructor(hasThreads: boolean) {
    const { h, missed } = this
    h.world.binding.core!.inFolder = (slow) => {
      for (const [name, before] of Object.entries(slow)) {
        const make = before as unknown as (...args: unknown[]) => number
        const noted = (...args: unknown[]): number => {
          missed.push(name)
          return make(...args)
        }
        slow[name] = noted as unknown as WebAssembly.ImportValue
      }
    }
    this.program = new Program(h, PAGES, hasThreads ? threadsMemory(PAGES) : undefined)
    if (hasThreads) secondThread(h)
    this.reader = new Program(h, PAGES)
    ;[this.reads, this.writes] = h.world.by.pipe(h.task)
  }
  saving(flag: FdFlag | 0 = FdFlag.SYNC, path = SAVED): number {
    const { task, world } = this.h
    return world.by.open(task, AT_CWD, path, true, Open.CREAT, Access.Write, flag, 0o644)
  }
  size(path = SAVED): number {
    return this.h.look(path).size
  }
  position(fd: number): number {
    return this.h.world.by.seek(this.h.task, fd, 0, Whence.CUR)
  }
  contents(path = SAVED): Uint8Array {
    return this.h.world.root.read(path)
  }
  /** How many questions the disk has not answered. */
  get asked(): number {
    const { store } = this.h.world
    return store[Head.SYNC_WANT]! - store[Head.SYNC_DONE]!
  }
  /** What the disk Worker says to all who have asked so far. */
  answers(errno = 0): void {
    const { store, wakes } = this.h.world
    expect(this.asked).toBeGreaterThan(0)
    Atomics.store(store, Head.SYNC_ERRNO, errno)
    Atomics.store(store, Head.SYNC_DONE, Atomics.load(store, Head.SYNC_WANT))
    wakes.diskAnswered()
  }
  /** The program has these bytes, in two pieces. */
  gives(bytes: Uint8Array): void {
    this.program.bytes.set(bytes, BUFFER)
    const half = bytes.length >> 1
    this.program.list([BUFFER, half], [BUFFER + half, bytes.length - half])
  }
  /** What happens in each wait. Any more of them end the call, which answers `undefined` then. */
  waits(...acts: readonly (() => void)[]): () => number {
    let waits = 0
    this.program.onPark = () => {
      const act = acts[waits++]
      if (!act) throw new Asleep("it waits again")
      act()
    }
    return () => waits
  }
  signal(): void {
    this.h.world.signals.kill(this.h.task.pid, Signal.INT)
  }
  /** The handler of that signal. */
  handles(act: () => void): () => number {
    const { h, program } = this
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let handled = 0
    program.place.seat.dispatch = () => {
      if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      handled++
      act()
      return RAN
    }
    return () => handled
  }
  /** The next call is a write to a pipe. It is over at once, moves its own bytes, and asks the disk for nothing. */
  expectPipeIsNew(what: string, program = this.program): void {
    const { reader, asked } = this
    const bytes = payload(LENGTH - 1, (this.next += 1000))
    program.bytes.set(bytes, BUFFER)
    program.list([BUFFER, bytes.length])
    program.onPark = () => {
      throw new Asleep("a write to a pipe with room waits")
    }
    expect([what, program.write(this.writes), program.moved]).toEqual([what, 0, bytes.length])
    expect([what, this.asked]).toEqual([what, asked])
    reader.list([BUFFER, PIPE_BYTES])
    reader.by = program.by
    expect([what, reader.read(this.reads), reader.moved]).toEqual([what, 0, bytes.length])
    expectBytes(what, reader.bytes.slice(BUFFER, BUFFER + bytes.length), bytes)
  }
  expectWhole(): void {
    const { h, missed } = this
    const { kernel } = h.world
    expect([h.wrong, missed, kernel.proc(h.task.slot, P.Uses), broken(h.world)]).toEqual([
      [],
      [],
      0,
      [],
    ])
  }
}
function both(name: string, work: (make: () => Scene) => void): void {
  inRust(name, () => work(() => new Scene(false)))
  inRust(`${name}, in a program with threads`, () => work(() => new Scene(true)))
}

both("a saved write is made once and told once, however often its program wakes", (make) => {
  for (const flag of [FdFlag.SYNC, FdFlag.DSYNC, FdFlag.RSYNC])
    for (const [name, write] of Object.entries(WRITES)) {
      const s = make()
      const fd = s.saving(flag)
      let end = 0
      for (const bytes of [LENGTH, LONG, LENGTH]) {
        const what = `${name} of ${bytes} bytes with ${flag}`
        s.gives(payload(bytes, end))
        const seen: unknown[] = []
        const look = (): void => void seen.push([s.program.moved, s.size(), s.asked])
        const waits = s.waits(look, look, () => {
          look()
          s.answers()
        })
        expect([what, write(s, fd, end), s.program.moved]).toEqual([what, 0, bytes])
        end += bytes
        expect([what, waits(), seen]).toEqual([
          what,
          3,
          Array.from({ length: 3 }, () => [undefined, end, 1]),
        ])
        expect([what, s.size(), s.position(fd)]).toEqual([what, end, name === "fd_write" ? end : 0])
      }
      expectBytes(name, s.contents(), payload(end))
      s.expectPipeIsNew(name)
      s.expectWhole()
    }
})

both("a saved write of nothing does not wait, though there is something to save", (make) => {
  for (const [name, write] of Object.entries(WRITES)) {
    const s = make()
    const fd = s.saving()
    s.gives(payload(LENGTH))
    expect([name, write(s, s.saving(0), 0)]).toEqual([name, 0])
    const waits = s.waits()
    const lists: readonly (readonly [number, number])[][] = [[], [[BUFFER, 0]]]
    for (const pieces of lists) {
      s.program.list(...pieces)
      const what = `${name} of ${pieces.length} pieces`
      expect([what, write(s, fd, 0), s.program.moved, s.asked, waits()]).toEqual([what, 0, 0, 0, 0])
    }
    expectBytes(name, s.contents(), payload(LENGTH))
    s.expectPipeIsNew(name)
    s.expectWhole()
  }
})

both("why a write could not be saved is told once, and not to the next call", (make) => {
  for (const [name, write] of Object.entries(WRITES)) {
    const s = make()
    const [fd, plain] = [s.saving(), s.saving(0, PLAIN)]
    let end = 0
    for (const errno of [Errno.IO, Errno.NOSPC, 0]) {
      const what = `${name}, and the disk says ${errno}`
      s.gives(payload(LENGTH, end))
      s.waits(() => s.answers(errno))
      const count = errno === 0 ? LENGTH : undefined
      expect([what, write(s, fd, end), s.program.moved]).toEqual([what, errno, count])
      end += LENGTH
      s.expectPipeIsNew(what)
      s.gives(payload(LENGTH, end))
      s.waits()
      expect([what, s.program.write(plain), s.program.moved]).toEqual([what, 0, LENGTH])
    }
    // As on Linux, the file has what could not be saved.
    expectBytes(name, s.contents(), payload(end))
    expect(s.size(PLAIN)).toBe(3 * LENGTH)
    s.expectWhole()
  }
})

both("what becomes of the pieces while the disk is asked makes no difference", (make) => {
  const outside = 0xffff_fff0
  for (const [name, write] of Object.entries(WRITES))
    for (const [first, second] of [
      [0, 0],
      [1, 1],
      [LENGTH * 2, LENGTH * 2],
      [outside, LENGTH],
    ] as const) {
      const s = make()
      const { program } = s
      const fd = s.saving()
      s.gives(payload(LENGTH))
      const change = (): void => {
        program.fill(STRANGE, LENGTH * 4)
        program.list([BUFFER, first], [BUFFER, second])
      }
      s.waits(change, () => s.answers())
      const what = `${name} with ${first}`
      expect([what, write(s, fd, 0), program.moved]).toEqual([what, 0, LENGTH])
      expectBytes(what, s.contents(), payload(LENGTH))
      s.expectPipeIsNew(what)
      s.expectWhole()
    }
})

/** The core in TypeScript wrote what comes before such a piece. As on Linux, nothing of this list is written or saved. */
both("a list with a piece outside the memory asks the disk for nothing", (make) => {
  for (const [name, write] of Object.entries(WRITES)) {
    const s = make()
    const fd = s.saving()
    const { program } = s
    program.fill(STRANGE, LENGTH)
    program.list([BUFFER, LENGTH], [PAGES * 65536, LENGTH])
    s.waits()
    const before = s.asked
    expect([name, write(s, fd, 0), program.moved]).toEqual([name, EFAULT, undefined])
    expect([name, s.size(), s.asked]).toEqual([name, 0, before])
    s.gives(payload(LENGTH))
    s.waits(() => s.answers())
    expect([name, write(s, fd, 0), program.moved]).toEqual([name, 0, LENGTH])
    expectBytes(name, s.contents(), payload(LENGTH))
    s.expectPipeIsNew(name)
    s.expectWhole()
  }
})

both("no signal ends a write that waits for the disk, but one that waits for a pipe", (make) => {
  for (const [name, write] of Object.entries(WRITES)) {
    const s = make()
    const { program, h } = s
    const handled = s.handles(() => {})
    const fd = s.saving()
    s.gives(payload(LENGTH))
    const waits = s.waits(
      () => s.signal(),
      () => s.answers(),
    )
    expect([name, write(s, fd, 0), program.moved]).toEqual([name, 0, LENGTH])
    expect([name, waits(), handled()]).toEqual([name, 2, 1])
    const full = payload(PIPE_BYTES)
    expect(h.world.by.write(h.task, s.writes, full)).toBe(PIPE_BYTES)
    s.gives(payload(LENGTH))
    s.waits(() => s.signal())
    expect([name, program.write(s.writes), program.moved]).toEqual([name, EINTR, undefined])
    expect([name, handled(), s.asked]).toEqual([name, 2, 0])
    const came = new Uint8Array(PIPE_BYTES)
    expect(h.world.by.read(h.task, s.reads, came)).toBe(PIPE_BYTES)
    expectBytes(name, came, full)
    s.expectPipeIsNew(name)
    s.expectWhole()
  }
})

both(
  "a write waits on for its own bytes when a handler writes to a pipe and saves another",
  (make) => {
    for (const [name, write] of Object.entries(WRITES)) {
      const s = make()
      const { program, h } = s
      const [fd, second] = [s.saving(), s.saving(FdFlag.SYNC, PLAIN)]
      const other = new Program(h)
      const inHandler: unknown[] = []
      const handled = s.handles(() => {
        s.expectPipeIsNew("in the handler", other)
        other.list([BUFFER, 3 * LENGTH])
        let waits = 0
        other.onPark = () => {
          waits++
          s.answers()
        }
        inHandler.push(other.write(second), other.moved, waits)
      })
      s.gives(payload(LENGTH))
      // The disk may have answered both at once. Then the outer one doesn't wait again.
      const waits = s.waits(
        () => s.signal(),
        () => {},
        () => {},
      )
      expect([name, write(s, fd, 0), program.moved]).toEqual([name, 0, LENGTH])
      expect([name, handled(), inHandler]).toEqual([name, 1, [0, 3 * LENGTH, 1]])
      expect(waits()).toBeLessThanOrEqual(2)
      expect([name, s.size(), s.size(PLAIN)]).toEqual([name, LENGTH, 3 * LENGTH])
      expectBytes(name, s.contents(), payload(LENGTH))
      s.expectPipeIsNew(name)
      s.expectWhole()
    }
  },
)

both("a write that a handler jumps out of leaves nothing to the next call", (make) => {
  for (const [name, write] of Object.entries(WRITES))
    for (const bytes of [LENGTH, LONG]) {
      const s = make()
      const { program, h } = s
      const what = `${name} of ${bytes} bytes`
      const fd = s.saving()
      const handled = s.handles(() => {
        throw JUMP
      })
      s.gives(payload(bytes))
      const waits = s.waits(() => s.signal())
      expect([what, isLeft(() => write(s, fd, 0))]).toEqual([what, true])
      expect([what, handled(), waits(), program.moved]).toEqual([what, 1, 1, undefined])
      program.place.seat.dispatch = undefined
      expect([what, h.world.kernel.proc(h.task.slot, P.Uses), s.asked]).toEqual([what, 0, 1])
      // The disk has not answered yet, and then it says something that nobody waits for.
      s.expectPipeIsNew(`${what}, before the disk answers`)
      s.answers(Errno.IO)
      s.expectPipeIsNew(`${what}, after that`)
      // Its bytes are in the file, and are not written again.
      expect([what, s.size()]).toEqual([what, bytes])
      s.gives(payload(LENGTH, bytes))
      const more = s.waits(() => s.answers())
      expect([what, write(s, fd, bytes), program.moved, more()]).toEqual([what, 0, LENGTH, 1])
      expectBytes(what, s.contents(), payload(bytes + LENGTH))
      s.expectWhole()
    }
})

both("a write whose program is ended leaves nothing to the next program", (make) => {
  for (const [name, write] of Object.entries(WRITES)) {
    const s = make()
    const { program, h } = s
    const child: Task = childOf(h, h.task)
    const next = new Program(h, PAGES)
    next.by = child
    const fd = s.saving()
    s.gives(payload(LENGTH))
    s.waits(() => h.world.signals.kill(h.task.pid, Signal.KILL))
    let thrown: unknown
    try {
      write(s, fd, 0)
    } catch (error) {
      thrown = error
    }
    expect([name, thrown === LEAVE, program.moved]).toEqual([name, true, undefined])
    h.world.seat.proc = child
    expect([name, s.size(), s.missed]).toEqual([name, LENGTH, []])
    s.expectPipeIsNew(`${name}, before the disk answers`, next)
    s.answers(Errno.IO)
    s.expectPipeIsNew(`${name}, after that`, next)
    expect(s.missed).toEqual([])
  }
})

inRust(
  "behind a lane a write that a handler jumps out of leaves nothing to the next call",
  async () => {
    const { BUFFER: AT, counted, Lanes, OUT, two, WASI } = behind!
    for (const name of Object.keys(WRITES)) {
      const jumped = new Error("the program is somewhere else")
      const { lanes, first, second, reads, writes } = two(new Lanes(true))
      const { kernel, store, wakes } = lanes.h.world
      first.handle(Signal.HUP, () => {
        throw jumped
      })
      expect(await first.open(SAVED, RIGHT_WRITE, Open.CREAT, FdFlag.SYNC)).toBe(0)
      const fd = first.out
      const make = (bytes: Uint8Array, place: bigint): number | Promise<number> => {
        if (name === "fd_write") return first.write(fd, bytes)
        first.bytes.set(bytes, AT)
        return first.call(WASI, name, fd, ...first.list([AT, bytes.length]), place, OUT)
      }
      const waiting = make(counted(LENGTH), 0n)
      expect([name, typeof waiting]).toEqual([name, "object"])
      await lanes.settle()
      void second.kill(first.pid, Signal.HUP)
      const thrown = await lanes.through(waiting).catch((error: unknown) => error)
      expect([name, thrown === jumped]).toEqual([name, true])
      endLeft(first.seat)
      expect([name, kernel.proc(first.seat.proc.slot, P.Uses)]).toEqual([name, 0])
      expect(await lanes.through(first.mask(MaskChange.Set, 0n))).toBe(0)
      const answers = (errno: number): void => {
        store[Head.SYNC_ERRNO] = errno
        store[Head.SYNC_DONE] = store[Head.SYNC_WANT]!
        wakes.diskAnswered()
      }
      const pipeIsNew = async (what: string): Promise<void> => {
        const before = store[Head.SYNC_WANT]
        const bytes = counted(LENGTH - 1)
        expect([what, first.write(writes, bytes), first.out]).toEqual([what, 0, bytes.length])
        expect([what, await lanes.through(second.read(reads, PIPE_BYTES / 2))]).toEqual([what, 0])
        expectBytes(what, second.bytes.slice(AT, AT + second.out), bytes)
        expect([what, store[Head.SYNC_WANT]]).toEqual([what, before])
      }
      await pipeIsNew(`${name}, before the disk answers`)
      answers(Errno.IO)
      await pipeIsNew(`${name}, after that`)
      expect([name, lanes.h.look(SAVED).size]).toEqual([name, LENGTH])
      const saving = make(counted(LENGTH), BigInt(LENGTH))
      await lanes.settle()
      answers(0)
      expect([name, await lanes.through(saving), first.out]).toEqual([name, 0, LENGTH])
      const all = lanes.h.world.root.read(SAVED)
      expectBytes(name, all, Uint8Array.from(Buffer.concat([counted(LENGTH), counted(LENGTH)])))
      expect([name, lanes.missed, broken(lanes.h.world)]).toEqual([name, [], []])
    }
  },
)
