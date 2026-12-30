/**
 * Descriptors that stand for a process, as `pidfd_open` makes them.
 * `LAB_CORE=rust-checked LAB_CORE_MODULES=DIRECTORY bun packages/waffle/tests/kernel/core/process-files.ts [WORD...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { FD_CLOEXEC, THREAD_OVER, Errno, G, P, Signal } from "../../../kernel/tables/layout.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { MAX_PROCESS_FILES, PROCESS_FILES_OPEN } from "../../../kernel/tables/rows.ts"
import { Disposition } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { inTime, toRead, toWrite } from "./polling.ts"
import { BUFFER } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const NO_SUCH_PID = 30_000
const STATUS = 3 << 8

function programOf(): readonly [h: Hand, program: EventProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new EventProgram(h)]
}
const ends = (h: Hand, { slot }: Task, status = STATUS): void => h.world.processes.end(slot, status)
const collect = (program: EventProgram, pid: number): number | undefined =>
  program.waitid(WaitId.PID, pid, WaitOption.EXITED | WaitOption.NOHANG)
/** What `poll` hears of a descriptor now. */
function shows(f: Findings, program: EventProgram, what: string, fd: number, want: string): void {
  f.equal(`${what}: the wait`, program.poll(toRead(fd), toWrite(fd), AT_ONCE), 0)
  f.equal(what, program.heard, want)
}
const AT_ONCE = inTime(Clock.MONOTONIC, 0)
const openFiles = (h: Hand): number => h.world.kernel.words[PROCESS_FILES_OPEN]!

const cases: Readonly<Record<string, Case>> = {
  "what cannot be opened"(f) {
    const [h, program] = programOf()
    for (const pid of [0, -1, -(2 ** 31)])
      f.equal(`process ${pid}`, program.pidfd(pid), -Errno.INVAL)
    f.equal("nobody has this number", program.pidfd(NO_SUCH_PID), -Errno.SRCH)
    for (const flag of [Flag.CLOEXEC, Flag.SEMAPHORE])
      f.equal(`flag ${flag}`, program.pidfd(h.task.pid, flag), -Errno.INVAL)
    f.equal("a flag comes first", program.pidfd(NO_SUCH_PID, Flag.CLOEXEC), -Errno.INVAL)
    f.equal("nothing is left", openFiles(h), 0)
    f.isWhole(h)
    isInRust(f, h, "pidfd_open")
  },
  "a descriptor of the process itself"(f) {
    const [h, program] = programOf()
    const fd = program.pidfd(h.task.pid, Flag.NONBLOCK)!
    f.equal("the descriptor", fd, 0)
    f.equal("exec closes it", h.world.kernel.fdWord(h.task.home, fd) & FD_CLOEXEC, FD_CLOEXEC)
    shows(f, program, "it runs", fd, "3 time")
    program.list([BUFFER, 128])
    f.equal("read", program.read(fd), Errno.INVAL)
    f.equal("write", program.write(fd), Errno.INVAL)
    f.equal("how many there are", openFiles(h), 1)
    f.equal("close", program.close(fd), 0)
    f.equal("how many are left", openFiles(h), 0)
    f.isWhole(h)
    isInRust(f, h, "pidfd_open", "fd_read", "fd_write", "fd_close", "poll_oneoff")
  },
  "a child ends, and its status is collected"(f) {
    const [h, program] = programOf()
    const [child, other] = [childOf(h, h.task), childOf(h, h.task)]
    const fd = program.pidfd(child.pid)!
    const unmoved = program.pidfd(other.pid)!
    shows(f, program, "it runs", fd, "3 time")
    ends(h, child)
    shows(f, program, "it has ended", fd, "1 in")
    const late = program.pidfd(child.pid)!
    shows(f, program, "opened after the end", late, "1 in")
    f.equal("collect", collect(program, child.pid), 0)
    for (const each of [fd, late])
      shows(f, program, `descriptor ${each}, once it is collected`, each, "1 in+hup, 2 hup")
    f.equal("it cannot be opened any more", program.pidfd(child.pid), -Errno.SRCH)
    shows(f, program, "another child", unmoved, "3 time")
    f.isWhole(h)
    isInRust(f, h, "pidfd_open", "poll_oneoff", "waitid", "end")
  },
  "a child that nobody will collect"(f) {
    const [h, program] = programOf()
    const child = childOf(h, h.task)
    const fd = program.pidfd(child.pid)!
    h.world.kernel.dispose(h.task.slot, Signal.CHLD, Disposition.Ignore, false)
    ends(h, child)
    shows(f, program, "it is gone at once", fd, "1 in+hup, 2 hup")
    f.isWhole(h)
  },
  "a later process gets the number"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const first = childOf(h, h.task)
    const old = program.pidfd(first.pid)!
    ends(h, first)
    collect(program, first.pid)
    kernel.words[G.NextPid] = first.pid
    const second = childOf(h, h.task)
    f.equal("the same number", second.pid, first.pid)
    const fresh = program.pidfd(second.pid)!
    shows(f, program, "the old one", old, "1 in+hup, 2 hup")
    shows(f, program, "the new one", fresh, "3 time")
    ends(h, second)
    shows(f, program, "the old one is as it was", old, "1 in+hup, 2 hup")
    shows(f, program, "the new one has ended", fresh, "1 in")
    f.isWhole(h)
  },
  "a poll, an epoll and another process wait for the end"(f) {
    const [h, program] = programOf()
    const child = childOf(h, h.task)
    const fd = program.pidfd(child.pid)!
    const epoll = program.epoll()!
    f.equal("watch", program.watch(epoll, fd), 0)
    const other = new EventProgram(h)
    other.by = childOf(h, h.task)
    f.equal("another process waits", other.poll(toRead(fd)), undefined)
    const wake = h.world.kernel.proc(other.by.slot, P.Wake)
    let waits = onWaits(program, () => ends(h, child))
    f.equal("poll", program.poll(toRead(fd)), 0)
    f.equal("what it hears", program.heard, "1 in")
    f.equal("waits of the poll", waits(), 1)
    f.isTrue("the other one was not woken", h.world.kernel.proc(other.by.slot, P.Wake) !== wake)
    f.equal("epoll", program.wait(epoll, 0), 0)
    f.equal("what it tells", program.told, `${fd} in`)
    waits = onWaits(program)
    f.equal("collect", collect(program, child.pid), 0)
    f.equal("epoll again", program.wait(epoll, 0), 0)
    f.equal("what it tells then", program.told, `${fd} in+hup`)
    f.equal("nothing waits", waits(), 0)
    f.isWhole(h)
    isInRust(f, h, "pidfd_open", "poll_oneoff", "epoll_ctl", "epoll_pwait")
  },
  "an epoll is woken by the end"(f) {
    const [h, program] = programOf()
    const child = childOf(h, h.task)
    const [fd, epoll] = [program.pidfd(child.pid)!, program.epoll()!]
    program.watch(epoll, fd)
    const waits = onWaits(program, () => ends(h, child))
    f.equal("epoll", program.wait(epoll, -1), 0)
    f.equal("what it tells", program.told, `${fd} in`)
    f.equal("waits", waits(), 1)
    f.isWhole(h)
  },
  "the end of a thread is not the end of its process"(f) {
    const [h, program] = programOf()
    const thread = secondThread(h)
    const fd = program.pidfd(h.task.pid)!
    const number = h.world.kernel.proc(thread.slot, P.Pid)
    f.equal("the number that its row has", program.pidfd(number), -Errno.SRCH)
    ends(h, thread, THREAD_OVER)
    shows(f, program, "it runs on", fd, "3 time")
    f.isWhole(h)
  },
  "as many as there is room for"(f) {
    const [h, program] = programOf()
    const { pid } = h.task
    for (let i = 0; i < MAX_PROCESS_FILES; i++) f.equal(`number ${i}`, program.pidfd(pid), i)
    f.equal("one more", program.pidfd(pid), -Errno.NFILE)
    f.equal("how many there are", openFiles(h), MAX_PROCESS_FILES)
    for (let i = 0; i < MAX_PROCESS_FILES; i++) program.close(i)
    f.equal("how many are left", openFiles(h), 0)
    f.equal("there is room again", program.pidfd(pid), 0)
    f.isWhole(h)
    isInRust(f, h, "pidfd_open", "fd_close")
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
