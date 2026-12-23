/** The open files that a call of a program with threads keeps until its import is over, see `holding.ts`. */
import { expect, test } from "bun:test"
import { BLOCK, type Calls } from "../abi/calls.ts"
import { parkPlacement, Restart } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { Question } from "../late/questions.ts"
import { AT_CWD, makeWorld, type World } from "./core/world.ts"
import { holding } from "./holding.ts"
import { F, Job, P } from "./kernel/layout.ts"
import type { Task } from "./task.ts"

const MODULE = 0
const READ = 1
const EBADF = 8

/** A process with a second thread. The test plays both. */
function scene(): World & { readonly p: Task; openAt(path: string): number; inodeOf(fd: number): number } {
  const world = makeWorld()
  const { kernel, calls, seat: { proc: p } } = world
  kernel.addModule(MODULE, Job.Exec)
  expect(kernel.spawnThread(p.slot, MODULE, 0)).toBeGreaterThan(0)
  p.threaded = true
  const openAt = (path: string): number => {
    const fd = calls.open(p, AT_CWD, path, true, 0, READ, 0, 0)
    expect(fd).toBeGreaterThanOrEqual(0)
    return fd
  }
  const inodeOf = (fd: number): number => calls.files.inoOf(kernel.fileWord(kernel.file(p.home, fd), F.Object))
  return { ...world, p, openAt, inodeOf }
}
const usesOf = ({ kernel, p }: { kernel: World["kernel"]; p: Task }): number[] => [kernel.proc(p.slot, P.Uses), kernel.proc(p.slot, P.UsesToo)]

test("an open file that gets the row of a closed one is another one", () => {
  const { kernel, p, openAt } = scene()
  const first = openAt("/etc/passwd")
  const row = kernel.file(p.home, first)
  const mark = kernel.markFile(row)
  kernel.close(p.home, first)
  const second = openAt("/etc/passwd")
  expect(kernel.file(p.home, second)).toBe(row)
  expect(kernel.markFile(row)).not.toBe(mark)
})

test("a call with two directories finds each of them, and lets go of both", () => {
  const { calls, kernel, p, openAt, inodeOf } = scene()
  const [open, etc] = [openAt("/open"), openAt("/etc")]
  const inodes = [inodeOf(open), inodeOf(etc)]
  expect([calls.base(p, open, "a"), calls.base(p, etc, "b")]).toEqual(inodes)
  expect(usesOf({ kernel, p }).every((use) => use !== 0)).toBe(true)
  calls.letGo(p, 0)
  expect(usesOf({ kernel, p })).toEqual([0, 0])
  // The other way round, as the first of them is not the one that is kept first.
  expect([calls.base(p, etc, "b"), calls.base(p, open, "a")]).toEqual(inodes.toReversed())
  calls.letGo(p, 0)
})

test("a call that waits keeps its directory when another thread closes it and opens another one", () => {
  const { calls, kernel, p, openAt, inodeOf } = scene()
  const fd = openAt("/open")
  const inode = inodeOf(fd)
  expect(calls.base(p, fd, "a")).toBe(inode)
  expect(calls.letGo(p, BLOCK)).toBe(BLOCK)
  kernel.close(p.home, fd)
  expect(openAt("/etc")).toBe(fd)
  expect(calls.base(p, fd, "a")).toBe(inode)
  calls.letGo(p, 0)
  expect(calls.base(p, fd, "a")).toBe(inodeOf(fd))
  calls.letGo(p, 0)
  kernel.close(p.home, fd)
  expect(calls.base(p, fd, "a")).toBe(-EBADF)
})

test("a rare wait that ends without a handler leaves nothing behind for the next call", () => {
  const { calls, kernel, seat, p, openAt } = scene()
  const fd = openAt("/open")
  const { questions } = calls.files
  const asked: Question[] = []
  questions.tell = (question) => void asked.push(question)
  // The C library has put a signal off, so the wait is cut short.
  const cut = { gone: () => false, deliverable: () => false, tick: () => 0, spent: () => false, cutShort: () => true } as unknown as Calls<Task>
  const parked = parkPlacement(cut, () => {
    throw new Error("nothing has to wait here")
  })
  seat.notes.push(calls.noteOf(seat))
  const waits = (): number => {
    expect(calls.base(p, fd, "a")).toBeGreaterThan(0)
    expect(usesOf({ kernel, p })[0]).not.toBe(0)
    p.ticket = 5
    return questions.ask(p.slot, 1, -1, 0, {})
  }
  const open = holding(parked, seat, calls).plain(seat, waits as unknown as WebAssembly.ImportValue, "", { restart: Restart.SYS, interrupted: () => EINTR })
  expect((open as () => number)()).toBe(EINTR)
  expect(usesOf({ kernel, p })).toEqual([0, 0])
  expect(p.ticket).toBe(0)
  expect(asked.map((question) => questions.isOpen(question))).toEqual([false])
})
