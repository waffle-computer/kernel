/** A write to a file that was opened with `O_SYNC` or the like is over when the disk has answered. */
import "../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { wrapped } from "../../../kernel/abi/gate.ts"
import { type BlockingImport, type Placement, Restart } from "../../../kernel/abi/placement.ts"
import { Access, EINTR, FdFlag, Open, Whence } from "../../../kernel/abi/wire.ts"
import { makeGuestImports } from "../../../kernel/calls/imports.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { AT_CWD, makeWorld, type World } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const WASI = "wasi_snapshot_preview1"
const WRITE = "fd_write"
const PWRITE = "fd_pwrite"
/** Only a program with threads has it. */
const SPAWN = { module: "wasi", name: "thread-spawn" }
const NEW_MODE = 0o644
const [IOVS, FROM, OUT] = [64, 1024, 128]
const LENGTH = 100
/** What no program ever hears. */
const UNTOLD = 0xdeadbeef

/** One program, and a disk that answers when the test says so. */
class Scene {
  readonly world: World = makeWorld(true)
  readonly write: BlockingImport
  readonly pwrite: BlockingImport
  constructor(hasThreads: boolean) {
    const { seat, guest, calls, files } = this.world
    const made = new Map<WebAssembly.ImportValue | undefined, BlockingImport>()
    const placement: Placement<Task> = {
      plain: ({ broken }, call, signature) => wrapped(signature, call, broken),
      blocking: (_seat, spec) => {
        const placed = (): number => 0
        made.set(placed, spec)
        return placed
      },
      charge() {},
      renew: () => 0,
      budget: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
      pause: () => 0 as never,
    }
    files.actFor(0, 0)
    const wanted = [WRITE, PWRITE].map((name) => ({ module: WASI, name }))
    if (hasThreads) wanted.push(SPAWN)
    // They are made while the program is loaded, before it has a process.
    const { proc } = seat
    seat.proc = undefined as unknown as Task
    const imports = makeGuestImports(wanted, seat, guest, calls, placement)[WASI]!
    seat.proc = proc
    this.write = made.get(imports[WRITE])!
    this.pwrite = made.get(imports[PWRITE])!
    guest.view.setUint32(IOVS, FROM, true)
    guest.view.setUint32(IOVS + 4, LENGTH, true)
  }
  open(path: string, flags: number): number {
    const { calls, seat } = this.world
    return calls.open(seat.proc, AT_CWD, path, true, Open.CREAT, Access.WRITE, flags, NEW_MODE)
  }
  /** Where the next write goes, and so how much was written. */
  end(fd: number): number {
    const { calls, seat } = this.world
    return calls.seek(seat.proc, fd, 0, Whence.CUR)
  }
  told(): number {
    return this.world.guest.view.getUint32(OUT, true)
  }
  begin(): void {
    this.world.guest.view.setUint32(OUT, UNTOLD, true)
  }
  /** The disk Worker's answer to all who have asked so far. */
  answer(errno = 0): void {
    const { w } = this.world.files
    Atomics.store(w, Head.SYNC_ERRNO, errno)
    Atomics.store(w, Head.SYNC_DONE, Atomics.load(w, Head.SYNC_WANT))
  }
}

const call = ({ call }: BlockingImport, fd: number, count = 1): number =>
  call(fd, IOVS, count, OUT, 0)
const [NAME, PLAIN] = ["/open/saved", "/open/plain"]
function both(name: string, work: (make: () => Scene) => void): void {
  test(name, () => work(() => new Scene(false)))
  test(`${name}, in a program with threads`, () => work(() => new Scene(true)))
}

both(
  "a write to a file with O_SYNC is over once the disk has all of it, and is made only once",
  (make) => {
    for (const flag of [FdFlag.SYNC, FdFlag.DSYNC, FdFlag.RSYNC]) {
      const scene = make()
      const { write } = scene
      const plain = scene.open(PLAIN, 0)
      expect(call(write, plain)).toBe(0)
      const fd = scene.open(NAME, flag)
      for (let i = 1; i < 4; i++) {
        scene.begin()
        expect(call(write, fd)).toBe(BLOCK)
        expect(call(write, fd)).toBe(BLOCK)
        expect(scene.told()).toBe(UNTOLD)
        scene.answer()
        expect(call(write, fd)).toBe(0)
        expect(scene.told()).toBe(LENGTH)
        expect(scene.end(fd)).toBe(i * LENGTH)
      }
    }
  },
)

both("fd_pwrite waits like fd_write, and one that writes nothing does not wait", (make) => {
  const scene = make()
  const { pwrite, write } = scene
  const fd = scene.open(NAME, FdFlag.SYNC)
  const at = 7
  const once = (): number => pwrite.call(fd, IOVS, 1, at, OUT)
  expect(once()).toBe(BLOCK)
  scene.answer()
  expect(once()).toBe(0)
  expect(scene.told()).toBe(LENGTH)
  expect(call(write, scene.open(PLAIN, 0))).toBe(0)
  // There is something to save, and it is not of these writes.
  const nothing = (written: () => number): void => {
    scene.begin()
    expect(written()).toBe(0)
    expect(scene.told()).toBe(0)
  }
  nothing(() => call(write, fd, 0))
  scene.world.guest.view.setUint32(IOVS + 4, 0, true)
  nothing(() => call(write, fd))
  nothing(once)
})

both(
  "the program hears why its bytes could not be saved, and the next write is a new one",
  (make) => {
    const scene = make()
    const { write } = scene
    const fd = scene.open(NAME, FdFlag.SYNC)
    for (const errno of [StoreErrno.IO, StoreErrno.NOSPC]) {
      scene.begin()
      expect(call(write, fd)).toBe(BLOCK)
      scene.answer(errno)
      expect(call(write, fd)).toBe(errno)
      expect(scene.told()).toBe(UNTOLD)
    }
    expect(call(write, fd)).toBe(BLOCK)
    scene.answer()
    expect(call(write, fd)).toBe(0)
    // As on Linux, the file has what could not be saved.
    expect(scene.end(fd)).toBe(3 * LENGTH)
  },
)

both(
  "what another thread does to the pieces while the disk is asked makes no difference",
  (make) => {
    const scene = make()
    const { view } = scene.world.guest
    const calls = {
      [WRITE]: (fd: number) => call(scene.write, fd, 2),
      [PWRITE]: (fd: number) => scene.pwrite.call(fd, IOVS, 2, 0, OUT),
    }
    for (const [name, once] of Object.entries(calls)) {
      const fd = scene.open(`/open/${name}`, FdFlag.SYNC)
      // The second piece is not in the memory yet, so only the first one is written.
      view.setUint32(IOVS + 8, view.byteLength, true)
      view.setUint32(IOVS + 12, LENGTH, true)
      expect(once(fd)).toBe(BLOCK)
      view.setUint32(IOVS + 8, FROM, true)
      scene.answer()
      expect(once(fd)).toBe(0)
      expect(scene.told()).toBe(LENGTH)
    }
  },
)

both("no signal ends a write that waits for the disk, but one that waits for a pipe", (make) => {
  const scene = make()
  const { write } = scene
  const { calls, seat } = scene.world
  const fd = scene.open(NAME, FdFlag.SYNC)
  expect(call(write, fd)).toBe(BLOCK)
  expect(write.restart).toBe(Restart.NOINTR)
  scene.answer()
  expect(call(write, fd)).toBe(0)
  const into = calls.pipe(seat.proc, 0) >> 16
  let result = 0
  while (result === 0) result = call(write, into)
  expect(result).toBe(BLOCK)
  expect(write.restart).toBe(Restart.SYS)
  expect(write.interrupted(into, IOVS, 1, OUT, 0)).toBe(EINTR)
})

both("a write waits on for its own bytes after a handler has written something else", (make) => {
  const scene = make()
  const { write } = scene
  const { notes } = scene.world.seat
  const [fd, plain] = [scene.open(NAME, FdFlag.SYNC), scene.open(PLAIN, 0)]
  expect(call(write, fd)).toBe(BLOCK)
  const { progress } = scene.world.seat
  const restores = notes.map((note) => note.putAside())
  scene.world.seat.progress = 0
  expect(call(write, plain)).toBe(0)
  scene.world.seat.progress = progress
  for (const restore of restores) restore()
  expect(write.restart).toBe(Restart.NOINTR)
  expect(call(write, fd)).toBe(BLOCK)
  scene.answer()
  expect(call(write, fd)).toBe(0)
  expect(scene.end(fd)).toBe(LENGTH)
})

both("a write that was cut off leaves nothing to the next call", (make) => {
  const scene = make()
  const { write } = scene
  const { calls, seat } = scene.world
  expect(call(write, scene.open(NAME, FdFlag.SYNC))).toBe(BLOCK)
  for (const note of seat.notes) note.forget()
  seat.progress = 0
  expect(call(write, calls.pipe(seat.proc, 0) >> 16)).toBe(0)
  expect(scene.told()).toBe(LENGTH)
})
