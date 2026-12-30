/** A mounted descriptor changes while the bridge is asking which file to use. */
import { setProcessWord } from "../../../../processes.ts"
import { diskSide } from "../../../../disk-side.ts"
import "../../../../../../kernel/core-install.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { EAGAIN } from "../../../../../../core/control/errno.ts"
import { BLOCK } from "../../../../../../kernel/abi/calls.ts"
import { ENDLESS } from "../../../../../../kernel/abi/placement.ts"
import { EBADF, EIO, Open, Whence } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { Program } from "../../../../compare/program.ts"
import { Core } from "../../../../core/builds.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Access, P } from "../../../../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../../../../kernel/tables/memory.ts"
import { Head, InodeField, LoadField, LoadState } from "../../../../../../kernel/tables/store.ts"
import { Ioctl } from "../../../../../../kernel/tables/termios.ts"
import { LockMode } from "../../../../../../kernel/tables/file-locks.ts"
import type { RustCore } from "../../../../core.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { INSIDE, Tree } from "./tree.ts"

const core = await chooseForFile(afterAll)
let tree: Tree
let world: World
let other: World
let look: typeof computer.look

beforeEach(() => {
  tree = new Tree()
  world = makeWorld(true)
  other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  look = computer.look
  mountIn([world, other], tree, { look: (file) => look(file) })
})
afterEach(() => tree.remove())

function open({ by, seat }: World, path: string, access: Access, flags = 0): number {
  const fd = by.open(seat.proc, AT_CWD, path, true, flags, access, 0, 0o666)
  expect(fd).toBeGreaterThanOrEqual(0)
  return fd
}
function replace(fd: number, path: string, access: Access, flags: number): void {
  expect(other.by.close(other.seat.proc, fd)).toBe(0)
  expect(open(other, path, access, flags)).toBe(fd)
}

/** Run another program at the retry, whether the bridge yields its turn or waits for the lock. */
function betweenAttempts(change: () => void) {
  const { kernel, calls, tasks, by } = world
  const rust = kernel.core as RustCore
  const neighbour = tasks[1]!
  const theirs = by.open(neighbour, AT_CWD, "/open/other", true, Open.CREAT, Access.Write, 0, 0o644)
  expect(theirs).toBeGreaterThanOrEqual(0)
  const tick = calls.tick
  const awaitLock = kernel.awaitLock.bind(kernel)
  let turns = 0
  const runOther = (): void => {
    turns++
    kernel.awaitLock = awaitLock
    calls.tick = tick
    const mine = world.seat.proc
    const second = new Program(world, false).as(neighbour)
    expect(second.writeText(theirs, "a different message")).toBe(0)
    world.seat.proc = mine
  }
  const locked = rust.locked.bind(rust)
  rust.locked = (name, ...args) => {
    if (name === "outside_open") {
      rust.locked = locked
      change()
      rust.spend(ENDLESS)
      calls.tick = () => BLOCK
      kernel.awaitLock = runOther
    }
    return locked(name, ...args)
  }
  return { program: new Program(world, false, undefined, runOther), turns: () => turns }
}

test.if(core !== Core.TYPESCRIPT)(
  "a write retries with its own bytes after another program uses the stage",
  () => {
    const target = "/open/target"
    const fd = open(world, `${FOLDER}/file`, Access.Write)
    const { program, turns } = betweenAttempts(() => replace(fd, target, Access.Write, Open.CREAT))
    const text = "the original bytes"
    expect(program.writeText(fd, text)).toBe(0)
    expect(turns()).toBe(1)
    const reader = new Program(world, false)
    expect(reader.read(open(world, target, Access.Read), text.length)).toBe(0)
    expect(Buffer.from(reader.moved()).toString()).toBe(text)
  },
)

test.if(core !== Core.TYPESCRIPT)("a terminal retry stages its own window size again", () => {
  const fd = open(world, `${FOLDER}/file`, Access.Write)
  const { program, turns } = betweenAttempts(() => {
    expect(other.by.close(other.seat.proc, fd)).toBe(0)
    const opener = new Program(other, false)
    expect(opener.call("tty_openpt", 0)).toBe(0)
    expect(opener.word()).toBe(fd)
  })
  const size = new Uint8Array(Uint16Array.of(50, 132, 800, 600).buffer)
  expect(program.call("tty_ioctl", fd, Ioctl.TIOCSWINSZ, size)).toBe(0)
  expect(turns()).toBe(1)
  expect(program.call("tty_ioctl", fd, Ioctl.TIOCGWINSZ)).toBe(0)
  expect(program.bytes.subarray(program.out, program.out + size.length)).toEqual(size)
})

test.if(core === Core.CHECKED || core === Core.LOADS)(
  "readdir uses the mounted directory kept while waiting for names",
  () => {
    const { at, by, files, kernel, seat } = world
    const cold = "/open/cold"
    expect(by.mkdir(seat.proc, AT_CWD, cold, 0o777)).toBe(0)
    const fd = open(world, cold, Access.Read, Open.DIRECTORY)
    const inode = at.inode + world.rowOf(cold) * InodeField.WORDS
    files.w[inode + InodeField.ABSENT] = 1
    files.w[inode + InodeField.COUNT] = 1
    setProcessWord(kernel, seat.proc.home, P.Threads, 1)
    seat.proc.threaded = true
    const rust = kernel.core as RustCore
    const locked = rust.locked.bind(rust)
    let lookups = 0
    rust.locked = (name, ...args) => {
      if (name === "outside_open" && ++lookups > 1) throw new Error("the kept directory was missed")
      return locked(name, ...args)
    }
    let waits = 0
    const program = new Program(world, true, undefined, () => {
      expect(++waits).toBe(1)
      const question = Head.LOADS + (FIRST_PROCESS_LOAD + seat.proc.slot) * LoadField.WORDS
      files.w[question + LoadField.ERRNO] = 0
      files.w[question + LoadField.STATE] = LoadState.DONE
      files.w[inode + InodeField.ABSENT] = 0
      files.w[inode + InodeField.COUNT] = 0
      const before = kernel.proc(seat.proc.slot, P.Wake)
      diskSide(kernel.memory, at).answered()
      expect(kernel.proc(seat.proc.slot, P.Wake)).not.toBe(before)
    })
    // The first lock looks up the stored directory. The next keeps the start of the listing.
    world.meanwhile = () => {
      world.meanwhile = () => replace(fd, `${FOLDER}/a`, Access.Read, Open.DIRECTORY)
    }
    expect(program.call("fd_readdir", fd, 512, 0)).toBe(0)
    expect([waits, lookups]).toEqual([1, 1])
    const [out, used] = program.outs
    const count = new DataView(program.memory.buffer).getUint32(used!, true)
    expect(Buffer.from(program.bytes.subarray(out!, out! + count)).toString()).toContain("file")
  },
)

const SetLock = { PROCESS: 1, FILE: 4 } as const
/** Only then does a call keep a file that it waits for. */
function hasThreads({ kernel, seat }: World): void {
  setProcessWord(kernel, seat.proc.home, P.Threads, 1)
  seat.proc.threaded = true
}
/** Replace the descriptor as the kernel takes the lock again, after the host supplied the range. */
function replaceAfterRange(fd: number, after?: () => void): void {
  const { kernel } = world
  hasThreads(world)
  const rust = kernel.core
  if (!rust) throw new Error("a mounted range needs the Rust core")
  const locked = rust.locked.bind(rust)
  rust.locked = (name, ...args) => {
    const answer = locked(name, ...args)
    if (name !== "outside_open") return answer
    rust.locked = locked
    world.meanwhile = () => {
      replace(fd, "/open/target", Access.Write, Open.CREAT)
      after?.()
    }
    return answer
  }
}
for (const whence of [Whence.CUR, Whence.END]) {
  test.if(core === Core.CHECKED || core === Core.LOADS)(
    `a relative unlock succeeds after another thread replaces the descriptor at whence ${whence}`,
    () => {
      const { kernel, seat } = world
      const fd = open(world, `${FOLDER}/file`, Access.Write)
      const replacement = open(world, "/open/target", Access.Write, Open.CREAT)
      const program = new Program(world, false)
      const start = whence === Whence.END ? INSIDE.length : 0
      const original = open(world, `${FOLDER}/file`, Access.Write)
      const concurrent = new Program(other, false)
      const lock = (caller: Program, at: number, how: number) =>
        caller.call("fd_lock", at, how, LockMode.WRITE, Whence.SET, start, 1)
      expect(lock(program, replacement, SetLock.PROCESS)).toBe(0)
      let replaced = false
      replaceAfterRange(fd, () => {
        // Closing fd released every process lock on the original file. Lock its byte again.
        expect(lock(concurrent, original, SetLock.PROCESS)).toBe(0)
        expect(lock(concurrent, original, SetLock.FILE)).toBe(EAGAIN)
        replaced = true
      })
      expect(program.call("fd_lock", fd, SetLock.PROCESS, LockMode.NONE, whence, 0, 1)).toBe(0)
      expect(replaced).toBe(true)
      expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
      expect(lock(program, original, SetLock.FILE)).toBe(0)
      expect(lock(program, fd, SetLock.FILE)).toBe(EAGAIN)
    },
  )
  test.if(core === Core.CHECKED || core === Core.LOADS)(
    `a relative lock stays on the mounted file after the host resolves whence ${whence}`,
    () => {
      const { kernel, seat } = world
      const fd = open(world, `${FOLDER}/file`, Access.Write)
      expect(world.by.seek(seat.proc, fd, 3, Whence.SET)).toBe(3)
      replaceAfterRange(fd)
      const program = new Program(world, false)
      const result = program.call("fd_lock", fd, SetLock.PROCESS, LockMode.WRITE, whence, 0, 10)
      expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
      expect(open(world, "/open/target", Access.Read)).toBeGreaterThan(fd)
      const fileLock = program.call("fd_lock", fd, SetLock.FILE, LockMode.WRITE, Whence.SET, 0, 0)
      expect([result, fileLock]).toEqual([EBADF, 0])
    },
  )
}

test.if(core === Core.CHECKED || core === Core.LOADS)(
  "a relative lock of a duplicated open file survives replacement of the descriptor",
  () => {
    const { kernel, seat, by } = world
    const path = `${FOLDER}/file`
    const fd = open(world, path, Access.Write)
    const duplicate = by.dup(seat.proc, fd, 0, false, false)
    expect(duplicate).toBeGreaterThan(fd)
    const another = open(world, path, Access.Write)
    replaceAfterRange(fd)
    const program = new Program(world, false)
    const atEnd = () =>
      program.call(
        "fd_lock",
        another,
        SetLock.PROCESS,
        LockMode.WRITE,
        Whence.SET,
        INSIDE.length,
        1,
      )
    expect(program.call("fd_lock", fd, SetLock.FILE, LockMode.WRITE, Whence.END, 0, 1)).toBe(0)
    expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
    expect(atEnd()).toBe(EAGAIN)
    expect(by.close(seat.proc, duplicate)).toBe(0)
    expect(atEnd()).toBe(0)
  },
)

const LONGER = "a much longer text"
/** Replace the descriptor by a longer file after the call has kept its own, and before the host is asked for the range. */
function replaceBeforeRange(fd: number): void {
  hasThreads(world)
  writeFileSync(tree.at("longer"), LONGER)
  // The first lock keeps the file. The next one is for the question of the host.
  world.meanwhile = () => {
    world.meanwhile = () => replace(fd, `${FOLDER}/longer`, Access.Write, 0)
  }
}
/** Locks one byte, counted from the end of the file. */
const lockAtEnd = (fd: number, how: number) =>
  new Program(world, false).call("fd_lock", fd, how, LockMode.WRITE, Whence.END, 0, 1)

test.if(core === Core.CHECKED || core === Core.LOADS)(
  "the host is asked for the end of the file that the lock keeps",
  () => {
    const { by, kernel, seat } = world
    const path = `${FOLDER}/file`
    const fd = open(world, path, Access.Write)
    expect(by.dup(seat.proc, fd, 0, false, false)).toBeGreaterThan(fd)
    const another = open(world, path, Access.Write)
    replaceBeforeRange(fd)
    expect(lockAtEnd(fd, SetLock.FILE)).toBe(0)
    expect(world.meanwhile).toBeUndefined()
    expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
    const program = new Program(world, false)
    const lockAt = (start: number) =>
      program.call("fd_lock", another, SetLock.PROCESS, LockMode.WRITE, Whence.SET, start, 1)
    expect([lockAt(INSIDE.length), lockAt(LONGER.length)]).toEqual([EAGAIN, 0])
  },
)

test.if(core === Core.CHECKED || core === Core.LOADS)(
  "a lock of the process ends when its descriptor is replaced before the host is asked",
  () => {
    const { kernel, seat } = world
    const fd = open(world, `${FOLDER}/file`, Access.Write)
    replaceBeforeRange(fd)
    expect(lockAtEnd(fd, SetLock.PROCESS)).toBe(EBADF)
    expect(world.meanwhile).toBeUndefined()
    expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
  },
)

test.if(core !== Core.TYPESCRIPT)("a relative lock lets its file go when the host fails", () => {
  const { kernel, seat } = world
  const fd = open(world, `${FOLDER}/file`, Access.Write)
  hasThreads(world)
  look = () => -EIO
  expect(lockAtEnd(fd, SetLock.PROCESS)).toBe(EIO)
  expect(kernel.proc(seat.proc.slot, P.Uses)).toBe(0)
  look = computer.look
  expect(lockAtEnd(fd, SetLock.PROCESS)).toBe(0)
})
