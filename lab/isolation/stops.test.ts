/**
 * A Worker that ends between any two steps of a change, for the changes that `core/stops.ts` leaves out. Another Worker
 * undoes or finishes what it left. Then every rule must hold, and the tables be as before the change or as after it. A
 * word that was changed without a note in the undo log shows up as a difference.
 */
import { beforeAll, expect, test } from "bun:test"
import { Open, Signal } from "../abi/wire.ts"
import type { Hand } from "../combined/core/cases.ts"
import { general } from "../combined/core/five.ts"
import { type Stop, tryAll } from "../combined/core/stops.ts"
import { AT_CWD, LONG, OTHER, stopClock } from "../combined/core/world.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { Disposition, WaitFor } from "../combined/kernel/kernel.ts"
import { F, Job, P } from "../combined/kernel/layout.ts"
import type { Task } from "../combined/task.ts"
import { brokenRules } from "./rules.ts"

const PAGE = 4096
type Call = (calls: CombinedCalls, p: Task, h: Hand) => unknown
const change = (call: Call, prepare?: Call, several = false, inPlace = false): Stop => ({
  ...(prepare && { prepare: (h: Hand) => void prepare(h.world.calls, h.task, h) }),
  call: (h) => call(h.world.calls, h.task, h),
  several,
  inPlace,
})
const bytes = (length: number): Uint8Array => new Uint8Array(length).fill(0x5a)
const WRITE = { write: true } as const
const child = ({ kernel }: CombinedCalls): number => kernel.find(newest)
let newest = 0
/** A child, and what it is good for. */
const bear: Call = ({ kernel }, p) => (newest = kernel.proc(kernel.fork(p.slot), P.Pid))
const SMALL_JOB = 100
const FROM_END = 2
/** A Worker that nobody else is. */
const THIRD = OTHER + 1

const CONDEMN = "a Worker has stopped"
/** Only the page says that a Worker has stopped. If the page stops, nobody goes on, so nobody sees a half told end. */
const HALF_TOLD = ["P4", "W2"]
const isHalfTold = (name: string, text: string): boolean => name === CONDEMN && HALF_TOLD.includes(text.slice(0, text.indexOf(":")))
const STOPS: Readonly<Record<string, Stop>> = {
  "make a directory": change((c, p) => c.mkdir(p, AT_CWD, "new-directory", 0o755)),
  "make a directory with a long name": change((c, p) => c.mkdir(p, AT_CWD, `${LONG}2`, 0o755)),
  "remove a directory": change((c, p) => c.rmdir(p, AT_CWD, "/open/d"), undefined, true),
  "remove a file": change((c, p) => c.unlink(p, AT_CWD, "/home/u/file"), undefined, true),
  "remove a file that is open": change((c, p) => c.unlink(p, AT_CWD, "/home/u/file"), (_, __, h) => h.open("/home/u/file")),
  "remove a long name": change((c, p) => c.unlink(p, AT_CWD, `/open/${LONG}`), undefined, true),
  "rename a file": change((c, p) => c.rename(p, AT_CWD, "/open/a", AT_CWD, "/home/u/pub/a")),
  "rename a file onto another": change((c, p) => c.rename(p, AT_CWD, "/open/a", AT_CWD, "/open/b"), undefined, true),
  "rename a directory": change((c, p) => c.rename(p, AT_CWD, "/home/u/pub", AT_CWD, "/open/pub")),
  "a second name": change((c, p) => c.link(p, AT_CWD, "/open/a", false, AT_CWD, "/open/again")),
  "a symbolic link": change((c, p) => c.symlink(p, "/somewhere/else", AT_CWD, "/open/link")),
  "other rights": change((c, p) => c.chmod(p, AT_CWD, "/open/a", true, 0o600)),
  "other times": change((c, p) => c.setTimes(p, 0, 1000n, 2000n), (_, __, h) => h.open("/open/a", WRITE)),
  "write into a page": change((c, p) => c.write(p, 0, bytes(10)), (_, __, h) => h.open("/home/u/file", WRITE), false, true),
  "write several pages": change((c, p) => c.write(p, 0, bytes(3 * PAGE + 5)), (_, __, h) => h.open("/home/u/file", WRITE)),
  "write behind the end": change((c, p) => c.write(p, 0, bytes(PAGE)), (c, p, h) => { h.open("/open/b", WRITE); c.seek(p, 0, 20 * PAGE, 0) }),
  "write at the end": change((c, p) => c.write(p, 0, bytes(100)), (c, p, h) => { h.open("/home/u/file", WRITE); c.seek(p, 0, 0, FROM_END) }, false, true),
  "make a file shorter": change((c, p) => c.truncate(p, 0, 5000), (_, __, h) => h.open("/home/u/file", WRITE)),
  "make a file longer": change((c, p) => c.truncate(p, 0, 100_000), (_, __, h) => h.open("/home/u/file", WRITE)),
  "a pipe": change((c, p) => c.pipe(p, 0)),
  "write into a pipe": change((c, p) => c.write(p, 1, bytes(100)), (c, p) => c.pipe(p, 0)),
  "write around the end of a pipe": change((c, p) => c.write(p, 1, bytes(5000)), (c, p) => { c.pipe(p, 0); for (let i = 0; i < 13; i++) { c.write(p, 1, bytes(5000)); c.read(p, 0, bytes(5000)) } }),
  "read from a pipe": change((c, p) => c.read(p, 0, bytes(100)), (c, p) => { c.pipe(p, 0); c.write(p, 1, bytes(50)) }),
  "wait for a pipe": change((c, p) => c.read(p, 0, bytes(100)), (c, p) => c.pipe(p, 0)),
  "close on exec": change((c, p) => c.cloexec(p, 0, 1), (_, __, h) => h.open("/etc")),
  "go to another directory": change((c, p) => c.chdir(p, "/home/u")),
  "the mask for new files": change((c, p) => c.umask(p, 0o77)),
  // Two changes. Only the process itself has these words, and it ends with its Worker.
  "a limit": change((c, p) => c.setLimit(p, 7, 10, 20), undefined, true),
  "a child": change((c, p) => c.kernel.fork(p.slot), (_, __, h) => { h.open("/etc"); h.open("/open/a") }),
  "another group": change((c, p) => c.setpgid(p, newest, newest), bear),
  "a job for a child": change((c) => c.kernel.dispatchJob(child(c), { kind: Job.Exec, module: 1, block: c.kernel.reserve(child(c), SMALL_JOB), value: 0, bytes: SMALL_JOB, arena: 0, from: 0 }, true), bear, true),
  "take a job": change((c) => c.kernel.nextJob(), (c, p, h) => {
    bear(c, p, h)
    c.kernel.addModule(1, Job.Exec)
    c.kernel.dispatchJob(child(c), { kind: Job.Exec, module: 1, block: c.kernel.reserve(child(c), SMALL_JOB), value: 0, bytes: SMALL_JOB, arena: 0, from: 0 }, true)
  }),
  "a new program": change((c, p) => c.kernel.prepareExec(p.slot), (c, p, h) => {
    h.open("/etc", { flags: Open.CLOEXEC })
    h.open("/open/a", { flags: Open.CLOEXEC })
    h.unlink("/open/a")
    c.kernel.dispose(p.slot, Signal.INT, Disposition.Handle, false)
  }, true),
  "the end of a child": change((c) => c.kernel.end(child(c), 0), (c, p, h) => {
    h.open("/etc")
    c.pipe(p, 0)
    bear(c, p, h)
  }, true),
  "the end of a parent": change((c) => c.kernel.end(child(c), 0), (c, p, h) => {
    bear(c, p, h)
    const parent = child(c)
    const [left, ended] = [c.kernel.fork(parent), c.kernel.fork(parent)]
    c.kernel.end(ended, 0)
    return left
  }, true),
  "collect a child": change((c, p) => c.kernel.wait(p.slot, WaitFor.Any, 0, false, new Int32Array(8)), (c, p, h) => {
    bear(c, p, h)
    c.kernel.end(child(c), 3)
  }),
  // Who is woken hears of it after the change. A Worker that ends in between is noticed, and then everybody is woken.
  "a signal": change((c, p) => c.kill(p, newest, Signal.TERM), bear, true),
  "a signal to all": change((c, p) => c.kill(p, -1, Signal.TERM), (c, p, h) => { bear(c, p, h); bear(c, p, h) }, true),
  "handle a signal": change((c, p) => c.kernel.dispose(p.slot, Signal.INT, Disposition.Handle, false)),
  "take a signal": change((c, p) => c.kernel.claimSignal(p.slot), (c, p) => {
    c.kernel.dispose(p.slot, Signal.INT, Disposition.Handle, false)
    c.kernel.kill(p.pid, Signal.INT)
  }),
  [CONDEMN]: change((c) => c.kernel.condemn(THIRD), (c) => { newest = c.kernel.proc(c.kernel.createHost(THIRD), P.Pid) }, true),
  "a terminal": change((c, p) => {
    const [input, output] = [0, 1].map((fd) => c.kernel.fileWord(c.kernel.file(p.slot, fd), F.Object)) as [number, number]
    return c.kernel.createTerminal(input, output, 24, 80)
  }, (c, p) => c.pipe(p, 0)),
}

beforeAll(stopClock)
for (const [name, stop] of Object.entries(STOPS)) {
  for (const durable of [false, true]) {
    test(`${name}${durable ? ", on disk" : ""}`, () => {
      const { steps, old, done, bad } = tryAll(general, name, stop, durable, ({ kernel, files }) => brokenRules(kernel, files).filter((text) => !isHalfTold(name, text)))
      expect(bad).toEqual([])
      expect(steps).toBeGreaterThan(0)
      console.log(`${name}: ${steps} steps, ${old} undone, ${done} done`)
    }, 60_000)
  }
}
