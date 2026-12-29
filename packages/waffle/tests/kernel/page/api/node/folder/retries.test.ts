/** A mounted descriptor changes while the bridge is asking which file to use. */
import { setProcessWord } from "../../../../processes.ts"
import "../../../../../../kernel/core-install.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { BLOCK } from "../../../../../../kernel/abi/calls.ts"
import { ENDLESS } from "../../../../../../kernel/abi/placement.ts"
import { Open } from "../../../../../../kernel/abi/wire.ts"
import { Program } from "../../../../compare/program.ts"
import { Core } from "../../../../core/builds.ts"
import { FOLDER } from "../../../../core/outside.ts"
import {
  Access,
  FIRST_PROCESS_LOAD,
  Head,
  InodeField,
  Ioctl,
  LoadField,
  LoadState,
  P,
  type RustCore,
} from "../../../../core.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { Tree } from "./tree.ts"

const core = await chooseForFile(afterAll)
let tree: Tree
let world: World
let other: World

beforeEach(() => {
  tree = new Tree()
  world = makeWorld(true)
  other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  mountIn([world, other], tree, {})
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
      kernel.wakeDiskWaiters()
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
