/**
 * What Linux says in `/proc` and TypeScript did not. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/proc-linux.ts [CASE...]`.
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { still } from "./still-clock.ts"
import { createHost, setProcessWord, endProcess, forkChild } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, WaitId, WaitOption, Whence, ENAMETOOLONG } from "../../../kernel/abi/wire.ts"
import {
  COMMAND_BASE,
  COMMAND_WORDS,
  Errno,
  F,
  FILE_BASE,
  G,
  P,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { TIME_UNITS } from "../../../kernel/core/long-times.ts"
import { C } from "../../../kernel/tables/commands.ts"
import { LONGEST_PATH } from "../../../kernel/tables/store.ts"
import { answering, AT_CWD, clock, newWorker, OTHER, stopClock, type World } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, runCases } from "./findings.ts"
import { ARGUMENTS, LOOK, Look, ROOM } from "./proc-look.ts"
import { asText, begins, fallsAsleep, wakesUp } from "./proc-scene.ts"
import { pathCases } from "./proc-paths.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import {
  bytesOf,
  chdir,
  fchdir,
  fstat,
  identityOf,
  link,
  mkdir,
  mkfifo,
  readAt,
  Rights,
  setTimes,
  setTimesOpen,
  stat,
  symlink,
  unlink,
} from "./programs.ts"
import { thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const { STAGE_BYTES } = AREA
/** More than one step of the module. */
const LONG = STAGE_BYTES + 3000
/** A user who isn't root. */
const SOMEBODY = 1000
/** Permission bits, without the kind of file. */
const BITS = 0o7777
/** Which number of `stat` counts the threads, behind the name of the program. */
const THREADS_IN_STAT = 17
/** And which ones how long it has run, and its children. */
const [RAN_IN_STAT, CHILDREN_IN_STAT] = [11, 13]
/** An hour in the units of 0.01 ms in which the kernel counts, and in ticks. A word of 32 bits has room for 12 of the first ones. */
const [HOUR, HOUR_OF_TICKS] = [360_000_000, 360_000]
const DAY_MS = 86_400_000
const MS_PER_TICK = 10
/** So little that every text about a process needs several reads. */
const PIECE = 3
/** A look at a name is over after fewer steps, when nobody writes. */
const STEPS_OF_LOOK = 40
/** What a call wants to do with a file. */
const May = { RUN: 1, WRITE: 2, READ: 4 } as const
/** So many partly read files that there are not enough blocks for their texts. */
const MANY_TEXTS = 100
/** So many that a list of them takes several steps. */
const MANY_FILES = 600

/** Runs `act` before each part that a long write brings to the stage. Nobody has the lock then. */
function beforeEachPart(h: Hand, act: () => void): void {
  const { stage } = h.world.kernel.core!
  const { set } = stage
  stage.set = (from, at) => {
    act()
    set.call(stage, from, at)
  }
}
/** The values that a word of 32 bits has. */
const WORD = 2 ** 32
/**
 * The program of a thread runs in its Worker for so many milliseconds more, and the Worker counts them as its host does. The row of
 * the thread has the same time, as far as its word has room.
 */
function worker({ kernel }: World, { slot }: Task): (ms: number) => void {
  let all = 0
  return (ms) => {
    all += ms
    const units = all * TIME_UNITS
    kernel.ran(slot, units, ms)
    const counted = kernel.proc(slot, P.Cpu) >>> 0
    if (counted !== units % WORD)
      throw new Error(`thread ${slot} ran ${units}, and its row has ${counted}`)
  }
}
const cases: Readonly<Record<string, Case>> = {
  ...pathCases,
  "a process that has ended has an empty cmdline"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/cmdline`
    const before = look.open(path)
    f.equal("before", look.text(path), asText(ARGUMENTS))
    look.end(child)
    f.equal("the path", look.text(path), "")
    f.equal("a file that was open", look.read(before), "")
    look.collect(child)
    f.equal("stat afterwards", look.program.stat(path), Errno.NOENT)
    f.isWhole(look.h)
  },
  "a thread has a directory under its own number"(f) {
    const look = new Look(f)
    const child = look.child()
    const row = thread(look.h, child, true)
    const { kernel } = look.h.world
    const number = kernel.proc(row, P.Pid)
    f.isTrue("it has the number of its process", number !== child.pid)
    f.equal("the arguments", look.text(`/proc/${number}/cmdline`), asText(ARGUMENTS))
    const status = look.text(`/proc/${number}/status`)
    f.isTrue(
      `whom it is about: ${status}`,
      status.includes(`\nTgid:\t${child.pid}\nPid:\t${number}\n`),
    )
    f.isTrue("its number in stat", look.text(`/proc/${number}/stat`).startsWith(`${number} (look)`))
    for (const thread of [number, child.pid])
      f.equal(`the thread ${thread}`, look.program.stat(`/proc/${number}/task/${thread}`), 0)
    f.equal("a stranger", look.program.stat(`/proc/${number}/task/${look.h.task.pid}`), Errno.NOENT)
    f.equal("a file of threads", look.program.stat(`/proc/${number}/none`), Errno.NOENT)
    f.isWhole(look.h)
  },
  "a thread keeps the path under which somebody has found it"(f) {
    const look = new Look(f)
    const child = look.child()
    const { kernel } = look.h.world
    const rows = [thread(look.h, child, true), thread(look.h, child, true)]
    const [one, other] = rows.map((row) => kernel.proc(row, P.Pid))
    const under = `/proc/${one}/task`
    const isIn = (path: string, wanted = path): void => {
      const fd = look.open(path)
      f.equal(path, look.program.readlink(`/proc/self/fd/${fd}`), wanted)
      f.equal(`close ${path}`, look.program.close(fd), 0)
    }
    isIn(under)
    for (const number of [child.pid, one, other]) {
      const path = `${under}/${number}`
      isIn(path)
      for (const name of ["comm", "stat", "status"]) isIn(`${path}/${name}`)
      isIn(`${path}/..`, under)
      isIn(`${path}/../../fd/..`, `/proc/${one}`)
      f.isTrue(`whom ${path} is about`, look.text(`${path}/stat`).startsWith(`${number} (`))
    }
    isIn(`/proc/${child.pid}/task/${other}`)
    isIn(`/proc/${child.pid}/task/${other}/..`, `/proc/${child.pid}/task`)
    // There is no number for one that is so far away, so it is known by the path below its process.
    for (const further of [200, 1000]) {
      kernel.words[G.NextPid]! += further
      const far = kernel.proc(thread(look.h, child, true), P.Pid)
      for (const name of ["", "/comm", "/stat", "/status"])
        isIn(`${under}/${far}${name}`, `/proc/${child.pid}/task/${far}${name}`)
      f.isTrue("whom it is about", look.text(`${under}/${far}/stat`).startsWith(`${far} (`))
    }
    const fd = look.open(`${under}/${other}`)
    endProcess(kernel, rows[0]!, THREAD_OVER)
    f.equal(
      "the path when the other thread is gone",
      look.program.readlink(`/proc/self/fd/${fd}`),
      "/ (deleted)",
    )
    f.isWhole(look.h)
  },
  "a thread that has made its last call is gone, though it keeps its row"(f) {
    const look = new Look(f)
    const child = look.child()
    const { kernel } = look.h.world
    const rows = [thread(look.h, child, true), thread(look.h, child, true)]
    const [last, other] = rows.map((row) => kernel.proc(row, P.Pid))
    const path = `/proc/${child.pid}`
    const counts = (when: string, wanted: number): void => {
      f.isTrue(`status ${when}`, look.text(`${path}/status`).includes(`\nThreads:\t${wanted}\n`))
      const [, fields = ""] = look.text(`${path}/stat`).split(") ")
      f.equal(`stat ${when}`, fields.split(" ")[THREADS_IN_STAT], `${wanted}`)
      f.equal(`links ${when}`, look.links(`${path}/task`), 2 + wanted)
      f.equal(`names ${when}`, look.names(`${path}/task`).length, wanted)
    }
    counts("before", 3)
    look.program.by = makeTask(rows[0]!, child.pid, child.slot)
    f.equal("its last call", look.program.endThread(), 0)
    look.program.by = undefined
    f.equal("its row", kernel.proc(rows[0]!, P.Pid), last)
    counts("afterwards", 2)
    f.equal(
      "who is left",
      look.names(`${path}/task`).toSorted().join(),
      [child.pid, other].map(String).toSorted().join(),
    )
    f.equal("its directory", look.program.stat(`${path}/task/${last}`), Errno.NOENT)
    f.equal("that under its own number", look.program.stat(`/proc/${last}`), Errno.NOENT)
    f.isWhole(look.h)
  },
  "most files have no end that somebody could look for"(f) {
    const look = new Look(f)
    const look3 = (path: string): number | undefined =>
      look.program.seek(look.open(path), 3, Whence.END)
    const own = ["status", "stat", "statm", "comm"].map((name) => `self/${name}`)
    const machine = ["cpuinfo", "loadavg", "meminfo", "stat", "uptime"]
    for (const name of own.concat(machine))
      f.equal(`the end of ${name}`, look3(`/proc/${name}`), Errno.INVAL)
    for (const name of ["self/cmdline", "sys/kernel/osrelease", "sys/kernel/pid_max", "self/fd"])
      f.equal(`the end of ${name}`, look3(`/proc/${name}`), 0)
    f.isWhole(look.h)
  },
  "whoever works in a directory still knows its path when something is mounted on it"(f) {
    const look = new Look(f)
    const { by, root } = look.h.world
    root.mkdir("/open/covered/deep")
    const child = look.child()
    f.equal("chdir", by.chdir(look.h.task, "/open/covered"), 0)
    f.equal("chdir deeper", by.chdir(child, "/open/covered/deep"), 0)
    root.mount("/open/covered")
    f.equal("its path", look.program.readlink("/proc/self/cwd"), "/open/covered")
    const deep = look.program.readlink(`/proc/${child.pid}/cwd`)
    f.equal("the path deeper", deep, "/open/covered/deep")
    f.isWhole(look.h)
  },
  "a process works in a directory of /proc, and in nothing else that is there"(f) {
    const look = new Look(f)
    const { h, program } = look
    const child = look.child()
    const isIn = (path: string): void =>
      f.equal(`it works in ${path}`, program.readlink("/proc/self/cwd"), path)
    const { kernel } = h.world
    const pid = kernel.proc(h.task.slot, P.Pid)
    const [own, other] = [pid, child.pid].map((number) => `/proc/${number}`)
    f.equal("its own", chdir(h, "/proc/self"), 0)
    isIn(own!)
    f.equal("a relative name", program.readlink("fd/../cwd"), own)
    f.equal("a thread of it", chdir(h, `task/${pid}`), 0)
    isIn(`${own}/task/${pid}`)
    f.equal("up from there", chdir(h, "../.."), 0)
    isIn(own!)
    f.equal("through a link of a directory", chdir(h, "cwd/fd"), 0)
    isIn(`${own}/fd`)
    const fd = look.open(other!)
    f.equal("where one is open", fchdir(h, fd), 0)
    f.equal("close it", program.close(fd), 0)
    isIn(other!)
    f.equal("a file", chdir(h, "comm"), Errno.NOTDIR)
    f.equal("a pipe", program.pipe(), 0)
    f.equal("the link of a pipe", chdir(h, "/proc/self/fd/0"), Errno.NOTDIR)
    f.equal("none", chdir(h, "none"), Errno.NOENT)
    isIn(other!)
    const [kept, tasks, fds] = ["", "/task", "/fd"].map((name) => look.open(`${other}${name}`))
    look.end(child)
    look.collect(child)
    for (const name of ["comm", ".", ".."])
      f.equal(`${name} when that process is gone`, program.stat(name), Errno.SRCH)
    f.equal("the directory itself", chdir(h, "."), Errno.SRCH)
    f.equal("the same where it is open", fchdir(h, kept!), Errno.SRCH)
    f.equal("make a name there", program.open("none", Rights.READ, 0, Open.CREAT), Errno.SRCH)
    f.equal("its path", chdir(h, other!), Errno.NOENT)
    f.equal("that of its threads", fchdir(h, tasks!), Errno.SRCH)
    f.equal("that of its open files", fchdir(h, fds!), 0)
    f.equal("stay there", chdir(h, "."), 0)
    f.equal("a name there", program.stat("0"), Errno.NOENT)
    f.equal("out of it", chdir(h, "/etc"), 0)
    isIn("/etc")
    f.isWhole(h)
  },
  "a path may lead through 40 links, also when something is to be made or removed at its end"(f) {
    const look = new Look(f)
    const { h, program } = look
    // Each `/proc/self/root` has two links, and the end has one.
    const name = (links: number): string =>
      `${"/proc/self/root".repeat((links - 1) / 2)}/proc/self/comm`
    f.equal("open or make", program.open(name(39), Rights.READ, 0, Open.CREAT), 0)
    f.equal("close", program.close(program.moved ?? -1), 0)
    f.equal("unlink", unlink(h, name(39)), Errno.PERM)
    f.equal("mkdir", mkdir(h, name(39)), Errno.EXIST)
    f.equal("open with too many", program.open(name(41), Rights.READ, 0, Open.CREAT), Errno.LOOP)
    f.equal("unlink with too many", unlink(h, name(41)), Errno.LOOP)
    f.isWhole(h)
  },
  "a link counts before anybody asks who may follow it"(f) {
    const look = new Look(f)
    const child = look.child()
    setProcessWord(look.h.world.kernel, look.h.task.slot, P.Uid, SOMEBODY)
    const stat = (times: number): number | undefined =>
      look.program.stat(`${"/proc/self/root".repeat(times)}/proc/${child.pid}/root`)
    f.equal("the last of 39", stat(19), Errno.ACCES)
    f.equal("the last of 41", stat(20), Errno.LOOP)
    f.isWhole(look.h)
  },
  "nobody works in a directory of /proc that they may not search"(f) {
    const look = new Look(f)
    const child = look.child()
    const { kernel } = look.h.world
    setProcessWord(kernel, look.h.task.slot, P.Uid, SOMEBODY)
    f.equal("the open files of root", chdir(look.h, `/proc/${child.pid}/fd`), Errno.ACCES)
    f.equal("the process", chdir(look.h, `/proc/${child.pid}`), 0)
    f.equal("a list of the files", look.h.open(`/proc/${child.pid}/fd`), -Errno.ACCES)
    f.isWhole(look.h)
  },
  "access asks for the rights of whoever calls"(f) {
    const look = new Look(f)
    const { h, program } = look
    const child = look.child()
    const own = "/proc/self/comm"
    const others = `/proc/${child.pid}`
    setProcessWord(h.world.kernel, h.task.slot, P.Uid, SOMEBODY)
    f.equal("its own name", program.access(own, May.READ | May.WRITE), 0)
    f.equal("run it", program.access(own, May.RUN), Errno.ACCES)
    f.equal("the name of another one", program.access(`${others}/comm`, May.READ), 0)
    f.equal("write it", program.access(`${others}/comm`, May.WRITE), Errno.ACCES)
    f.equal("the files of another one", program.access(`${others}/fd`, May.READ), Errno.ACCES)
    setProcessWord(h.world.kernel, h.task.slot, P.Uid, 0)
    f.equal("root lists the files", program.access(`${others}/fd`, May.READ | May.RUN), 0)
    f.equal("root runs what nobody can run", program.access(own, May.RUN), Errno.ACCES)
    f.isWhole(h)
  },
  "access through the link of a pipe asks for the pipe"(f) {
    const look = new Look(f)
    const { h, program } = look
    setProcessWord(h.world.kernel, h.task.slot, P.Uid, SOMEBODY)
    f.equal("pipe", program.pipe(), 0)
    const [end, other] = [0, 4].map((at) => program.view.getInt32(OUT + at, true))
    // The input and the output of the process.
    f.equal("the ends", [end, other].join(), "0,1")
    for (const path of [
      `/proc/self/fd/${end}`,
      `/proc/self/fd/${other}`,
      "/dev/stdin",
      "/dev/stdout",
    ])
      for (const [what, mode] of Object.entries({ READ: May.READ, WRITE: May.WRITE }))
        f.equal(`${what} ${path}`, program.access(path, mode), 0)
    f.isWhole(h)
  },
  "the program of a process may be behind 40 links"(f) {
    const look = new Look(f)
    const { h, program } = look
    const file = "/etc/passwd"
    const name = (links: number): string => `/open/links${links}`
    for (let links = 1; links <= 40; links++)
      f.equal("symlink", symlink(h, links === 1 ? file : name(links - 1), name(links)), 0)
    for (const links of [1, 19, 20, 39, 40]) {
      begins(h.world, h.task.slot, { ...LOOK, path: name(links) }, file)
      f.equal(`behind ${links}`, program.readlink("/proc/self/exe"), file)
    }
    f.isWhole(h)
  },
  "a path has an end, however deep the directory is"(f) {
    const look = new Look(f)
    const { by } = look.h.world
    const { task } = look.h
    const name = "n".repeat(200)
    let path = "/open"
    f.equal("the first", by.chdir(task, path), 0)
    for (let bytes = path.length; bytes < 2 * STAGE_BYTES; bytes += name.length + 1) {
      f.equal("mkdir", by.mkdir(task, AT_CWD, name, 0o755), 0)
      f.equal("chdir", by.chdir(task, name), 0)
      path += `/${name}`
      if (path.length > LONGEST_PATH && path.length < STAGE_BYTES) continue
      const told = look.program.readlink("/proc/self/cwd")
      f.equal(`with ${path.length} bytes`, told, path.length < LONGEST_PATH ? path : ENAMETOOLONG)
    }
    f.isWhole(look.h)
  },
  "O_CREAT sees the trailing slash before the long name under /proc/self/fd"(f) {
    const { program, h } = new Look(f)
    const path = `/proc/self/fd//${"x".repeat(256)}/`
    f.equal("create", program.open(path, Rights.READ, 0, Open.CREAT), Errno.ISDIR)
    f.isWhole(h)
  },
  "the link of a pipe says the number that fstat tells"(f) {
    const look = new Look(f)
    f.equal("pipe", look.program.pipe(), 0)
    const ends = [0, 4].map((at) => look.program.view.getInt32(OUT + at, true))
    const says = ends.map((fd) => look.program.readlink(`/proc/self/fd/${fd}`))
    for (const [index, fd] of ends.entries()) {
      fstat(look.h, fd)
      f.equal(`end ${index}`, says[index], `pipe:[${identityOf(look.h).split(",")[1]}]`)
    }
    f.equal("both ends", says[0], says[1])
    f.isWhole(look.h)
  },
  "the link of an open FIFO says its name, and leads to the same FIFO"(f) {
    const look = new Look(f)
    const { h, program } = look
    const path = "/open/fifo"
    f.equal("mkfifo", mkfifo(h, path), 0)
    f.equal("open", program.open(path, Rights.BOTH), 0)
    const fd = program.opened!
    const link = `/proc/self/fd/${fd}`
    f.equal("what it says", program.readlink(link), path)
    fstat(h, fd)
    const opened = identityOf(h)
    f.equal("stat", stat(h, link), 0)
    f.equal("what it leads to", identityOf(h), opened)
    f.equal("open it again", program.open(link, Rights.BOTH), 0)
    const again = program.opened!
    f.equal("write to the one", look.write(fd, "round"), 0)
    f.equal("read from the other", look.read(again), "round")
    f.equal("unlink", unlink(h, path), 0)
    f.equal("what it says then", program.readlink(link), "/ (deleted)")
    f.isWhole(h)
  },
  "only a stored file gets another name, also by its descriptor"(f) {
    const look = new Look(f)
    const { h, program } = look
    f.equal("pipe", program.pipe(), 0)
    const pipe = `/proc/self/fd/${program.view.getUint32(OUT, true)}`
    const file = `/proc/self/fd/${look.open("/open/a")}`
    const name = "/open/again"
    // A pipe, the link to it, and what is computed are on other file systems.
    for (const [from, flags] of [
      [pipe, FOLLOW],
      [pipe, 0],
      [file, 0],
      ["/proc/uptime", 0],
    ] as const)
      f.equal(`link of ${from} with ${flags}`, link(h, from, name, flags), StoreErrno.XDEV)
    f.equal("link of a file that is open", link(h, file, name, FOLLOW), 0)
    f.equal("the file", h.look(name).ino, h.look("/open/a").ino)
    f.equal("a name that is there", link(h, pipe, name, FOLLOW), Errno.EXIST)
    f.isWhole(h)
  },
  "a call that sets no time doesn't ask for the file, and any other one is refused"(f) {
    const look = new Look(f)
    const { h } = look
    const open = look.open("/proc/uptime")
    f.equal("a file that is open", setTimesOpen(h, open, 0), 0)
    for (const path of ["/proc/uptime", "/proc/none"])
      f.equal(`no time of ${path}`, setTimes(h, path, 0), 0)
    f.equal("both times of what is open", setTimesOpen(h, open), Errno.PERM)
    f.equal("both times", setTimes(h, "/proc/uptime"), Errno.PERM)
    f.equal("both times of nothing", setTimes(h, "/proc/none"), Errno.NOENT)
    f.isWhole(h)
  },
  "truncate needs a file, and first a size that a file can have"(f) {
    const look = new Look(f)
    const { program } = look
    f.equal("pipe", program.pipe(), 0)
    const end = program.view.getInt32(OUT + 4, true)
    f.equal("a pipe", program.truncate(`/proc/self/fd/${end}`, 0), Errno.INVAL)
    f.equal("a directory", program.truncate("/proc/self", 0), Errno.ISDIR)
    f.equal("a file that takes a name", program.truncate("/proc/self/comm", 0), 0)
    for (const path of ["/proc/self", "/proc/none", "/open", "/none"])
      f.equal(`less than nothing of ${path}`, program.truncate(path, -1), Errno.INVAL)
    f.isWhole(look.h)
  },
  "nobody can save what is computed"(f) {
    const look = new Look(f)
    for (const path of ["/proc/self", "/proc/self/comm", "/proc/uptime"]) {
      const fd = look.open(path)
      f.equal(`fsync of ${path}`, look.program.sync(fd), Errno.INVAL)
      f.equal(`fdatasync of ${path}`, look.program.datasync(fd), Errno.INVAL)
    }
    f.isWhole(look.h)
  },
  "a link that nobody follows is no directory"(f) {
    const look = new Look(f)
    const { program } = look
    for (const path of ["/proc/self", "/proc/self/cwd", "/dev/stdin"]) {
      f.equal(
        `${path} as a directory`,
        program.open(path, Rights.READ, 0, Open.DIRECTORY, 0),
        Errno.NOTDIR,
      )
      f.equal(`${path} to read it`, program.open(path, Rights.READ, 0, 0, 0), Errno.LOOP)
      const both = Open.PATH | Open.DIRECTORY
      f.equal(
        `the name ${path} as a directory`,
        program.open(path, Rights.READ, 0, both, 0),
        Errno.NOTDIR,
      )
      f.equal(`the name ${path}`, program.open(path, Rights.READ, 0, Open.PATH, 0), 0)
      f.equal(`close ${path}`, program.close(program.moved!), 0)
    }
    f.isWhole(look.h)
  },
  "the links of files without a name say what they are"(f) {
    const look = new Look(f)
    f.equal("pipe", look.program.pipe(), 0)
    const fd = look.program.view.getInt32(OUT, true)
    const { h } = look
    const kinds: readonly (readonly [kind: Kind, says: string])[] = [
      [Kind.EVENT, "anon_inode:[eventfd]"],
      [Kind.TIMER, "anon_inode:[timerfd]"],
      [Kind.SIGNAL, "anon_inode:[signalfd]"],
      [Kind.EPOLL, "anon_inode:[eventpoll]"],
      [Kind.INOTIFY, "anon_inode:inotify"],
    ]
    const { kernel } = h.world
    const at = FILE_BASE + kernel.file(h.task.slot, fd) * F.WORDS
    const row = kernel.words.subarray(at, at + F.WORDS)
    const before = row.slice()
    row[F.Target] = 0
    for (const [kind, says] of kinds) {
      row[F.Kind] = kind
      f.equal(says, look.program.readlink(`/proc/self/fd/${fd}`), says)
    }
    row.set(before)
    f.isWhole(h)
  },
  "the process with the last number has a directory too"(f) {
    const look = new Look(f)
    const { words } = look.h.world.kernel
    words[G.NextPid] = Number(look.text("/proc/sys/kernel/pid_max")) - 1
    const last = look.child()
    const { pid } = look.child()
    f.isTrue(`numbers begin again: ${pid} after ${last.pid}`, pid < last.pid)
    for (const number of [last.pid, pid])
      f.isTrue(`its number in stat`, look.text(`/proc/${number}/stat`).startsWith(`${number} (`))
    f.isWhole(look.h)
  },
  "a file whose last name is gone gets no other one"(f) {
    for (const isDurable of [false, true]) {
      const h = new Hand(isDurable)
      h.addProc()
      const program = new Program(h)
      h.world.programs.beFirst(0)
      const [path, name] = ["/open/gone", "/open/back"]
      f.equal("open", program.open(path, Rights.BOTH, 0, Open.CREAT), 0)
      const fd = program.opened!
      const again = (): number => link(h, `/proc/self/fd/${fd}`, name, FOLLOW)
      f.equal("link while it has a name", again(), 0)
      for (const each of [path, name]) f.equal(`unlink ${each}`, unlink(h, each), 0)
      f.equal("link when it has none", again(), Errno.NOENT)
      f.equal("the name", program.stat(name), Errno.NOENT)
      f.equal("close", program.close(fd), 0)
      f.isWhole(h)
    }
  },
  "no process has the number 0"(f) {
    const look = new Look(f)
    for (const path of ["0", "0/stat", "0/../uptime"])
      f.equal(path, look.program.stat(`/proc/${path}`), Errno.NOENT)
    f.equal("open", look.h.open("/proc/0/..", { flags: Open.PATH }), -Errno.NOENT)
  },
  "not even root opens a file for writing that nobody can change"(f) {
    const look = new Look(f)
    look.h.as(0)
    for (const path of ["uptime", "self/stat", "sys/kernel/osrelease"])
      f.equal(path, look.h.open(`/proc/${path}`, { write: true }), -Errno.ACCES)
  },
  "nobody can wait for a process or a group that no number names"(f) {
    const look = new Look(f)
    const child = look.child()
    const ask = (kind: number, id: number): number | undefined =>
      look.program.waitid(kind, id, WaitOption.EXITED | WaitOption.NOHANG)
    for (const kind of [-1, 3, 4, 1000]) f.equal(`kind ${kind}`, ask(kind, child.pid), -Errno.INVAL)
    for (const id of [0, -1, -child.pid])
      f.equal(`process ${id}`, ask(WaitId.PID, id), -Errno.INVAL)
    f.equal("group -1", ask(WaitId.PGID, -1), -Errno.INVAL)
    f.equal("the own group", ask(WaitId.PGID, 0), 0)
    f.equal("any, whatever the number says", ask(WaitId.ALL, -1), 0)
    f.isWhole(look.h)
  },
  "each thread has a name of its own and began when it was made"(f) {
    const look = new Look(f)
    const { h } = look
    const { kernel } = h.world
    const [first, stranger] = [h.task, look.child()]
    const name = (path: string, text: string): number | undefined => {
      const fd = look.open(`/proc/${path}/comm`, { write: true })
      const errno = look.write(fd, text)
      f.equal(`close ${path}`, look.program.close(fd), 0)
      return errno
    }
    /** What all three files say. */
    const isCalled = (path: string, wanted: string): void => {
      const stat = look.text(`/proc/${path}/stat`)
      const status = look.text(`/proc/${path}/status`)
      const names = [look.text(`/proc/${path}/comm`).trimEnd()].concat(
        /^Name:\t(.*)$/m.exec(status)![1]!,
        / \((.*)\) /.exec(stat)![1]!,
      )
      f.equal(path, names.join(), Array(3).fill(wanted).join())
    }
    f.equal("name the first", name("self", "leader"), 0)
    clock.now += 5000
    const rows = [thread(h, first, true), thread(h, first, true)]
    const [leader, one, other] = [first.slot].concat(rows).map((row) => kernel.proc(row, P.Pid))
    for (const pid of [leader, one, other]) isCalled(`self/task/${pid}`, "leader")
    const beganAt = (path: string): number =>
      Number(look.text(`/proc/${path}/stat`).split(") ")[1]!.split(" ")[19])
    f.equal("ticks later", beganAt(`self/task/${one}`) - beganAt("self"), 500)
    f.equal("name one", name(`self/task/${one}`, "one"), 0)
    for (const path of [`self/task/${one}`, `${one}`]) isCalled(path, "one")
    for (const path of ["self", `self/task/${leader}`, `${other}`]) isCalled(path, "leader")
    f.equal("name it at the other path", name(`${one}`, "again"), 0)
    f.equal("name the first again", name("self", "changed"), 0)
    for (const path of [`self/task/${one}`, `${one}`]) isCalled(path, "again")
    isCalled(`${other}`, "leader")
    isCalled("self", "changed")
    f.equal("name a stranger", name(`${stranger.pid}`, "mine"), Errno.INVAL)
    const child = forkChild(kernel, rows[0]!)
    isCalled(`${kernel.proc(child, P.Pid)}`, "again")
    f.isWhole(h)
  },
  "a long write gives the name that it begins with, and stays in the file that it began with"(f) {
    const look = new Look(f)
    const { h, program } = look
    const { kernel } = h.world
    const { slot, pid } = h.task
    thread(h, h.task, true)
    h.task.threaded = true
    const fd = look.open("/proc/self/comm", { write: true })
    const another = look.open("/open/another", { flags: Open.CREAT, write: true })
    let parts = 0
    // Another thread puts another file there between the parts of the write.
    beforeEachPart(h, () => {
      if (++parts !== 2) return
      f.equal("dup2", h.other.by.dup(makeTask(slot, pid), another, fd, true, false), fd)
    })
    program.fill("a".charCodeAt(0), STAGE_BYTES)
    program.bytes.fill("b".charCodeAt(0), BUFFER + STAGE_BYTES, BUFFER + LONG)
    program.list([BUFFER, LONG])
    f.equal("write", program.write(fd), 0)
    f.equal("its count", program.moved, LONG)
    f.equal("parts", parts, 2)
    f.equal("the name", kernel.commands.of(slot).name, "a".repeat(15))
    f.equal("bytes in the other file", h.look("/open/another").size, 0)
    f.isWhole(h)
  },
  "the directory of the threads has a link for each"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/task`
    for (const threads of [1, 2, 3]) {
      f.equal(`links with ${threads}`, look.links(path), 2 + threads)
      thread(look.h, child, true)
    }
    f.equal("links of the process's directory", look.links(`/proc/${child.pid}`), 2)
  },
  "the settings have directories with one link"(f) {
    const look = new Look(f)
    for (const path of ["/proc/sys", "/proc/sys/kernel"]) f.equal(path, look.links(path), 1)
  },
  "root can write the highest number of a process as it is, and no other"(f) {
    const look = new Look(f)
    const path = "/proc/sys/kernel/pid_max"
    f.equal("stat", look.program.stat(path), 0)
    f.equal("its mode", look.program.facts.mode & BITS, 0o644)
    const most = look.text(path).trimEnd()
    look.h.as(0)
    const fd = look.open(path, { write: true })
    for (const text of [most, `${most}\n`]) f.equal(`write ${text}`, look.write(fd, text), 0)
    const others = ["", "\n", "1", `${most}0`, `${most}\n\n`, `${most} x`, "x", "-1", "9999999999"]
    for (const text of others.slice(1))
      f.equal(`write ${JSON.stringify(text)}`, look.write(fd, text), Errno.INVAL)
    look.h.as(1)
    f.equal("somebody else", look.h.open(path, { write: true }), -Errno.ACCES)
  },
  "the process that began last counts when it is gone"(f) {
    const look = new Look(f)
    const newest = (): number => Number(look.text("/proc/loadavg").trimEnd().split(" ").at(-1))
    const begun = (): number => Number(/^processes (\d+)$/m.exec(look.text("/proc/stat"))![1])
    const child = look.child()
    f.equal("while it runs", newest(), child.pid)
    const count = begun()
    look.end(child)
    look.collect(child)
    f.equal("when it is collected", newest(), child.pid)
    f.equal("how many began", begun(), count)
  },
  "what the page has for itself is no process"(f) {
    const look = new Look(f)
    const { kernel } = look.h.world
    const [names, load] = [look.names("/proc").join(), look.text("/proc/loadavg")]
    const slot = createHost(kernel, OTHER)
    f.isTrue(`a process of the page: ${slot}`, slot >= 0)
    const pid = kernel.proc(slot, P.Pid)
    for (const path of [`/proc/${pid}`, `/proc/${pid}/status`, `/proc/${pid}/fd`])
      f.equal(`stat of ${path}`, look.program.stat(path), Errno.NOENT)
    f.equal("the names", look.names("/proc").join(), names)
    const running = (text: string): string => text.split(" ")[3]!
    f.equal("how many there are", running(look.text("/proc/loadavg")), running(load))
    f.isWhole(look.h)
  },
  "whoever runs or waits for its turn is running"(f) {
    const look = new Look(f)
    const { kernel } = look.h.world
    const child = look.child()
    const row = thread(look.h, child, true)
    const paths = [`${child.pid}/stat`, `${child.pid}/task/${kernel.proc(row, P.Pid)}/stat`]
    const states = (): string =>
      paths.map((path) => /\) (\w) /.exec(look.text(`/proc/${path}`))![1]).join("")
    const rows = [child.slot, row] as const
    f.equal("they run", states(), "RR")
    const own = look.h.other.kernel
    for (const [index, slot] of rows.entries()) {
      fallsAsleep(own, slot, kernel.proc(slot, P.Wake))
      f.equal("one sleeps", states(), ["SR", "RS"][index])
      look.h.world.wakes.wakeProcess(slot)
      f.equal("somebody has woken it", states(), "RR")
      wakesUp(own, slot)
      f.equal("it goes on", states(), "RR")
    }
    const status = look.text(`/proc/${child.pid}/status`)
    f.isTrue(`its status: ${status}`, status.includes("\nState:\tR (running)\n"))
    look.h.world.signals.kill(child.pid, Signal.STOP)
    f.equal("they are stopped", states(), "TT")
  },
  "the time that programs have run goes on after 12 hours"(f) {
    const look = new Look(f)
    const { kernel } = look.h.world
    const child = look.child()
    const row = thread(look.h, child, true)
    const other = thread(look.h, child, true)
    /** Its own ticks, and those of its children. */
    const ran = (path: string): string => {
      const [, fields = ""] = look.text(`/proc/${path}`).split(") ")
      const columns = fields.split(" ")
      return [columns[RAN_IN_STAT], columns[CHILDREN_IN_STAT]].join()
    }
    const own = look.h.other.kernel
    own.ran(child.slot, 20 * HOUR)
    own.ran(row, 30 * HOUR)
    own.ran(other, 13 * HOUR)
    f.equal("a process", ran(`${child.pid}/stat`), `${63 * HOUR_OF_TICKS},0`)
    const task = `${child.pid}/task/${kernel.proc(row, P.Pid)}/stat`
    f.equal("a thread", ran(task), `${30 * HOUR_OF_TICKS},0`)
    endProcess(kernel, other, THREAD_OVER)
    f.equal("after a thread has ended", ran(`${child.pid}/stat`), `${63 * HOUR_OF_TICKS},0`)
    endProcess(kernel, row, THREAD_OVER)
    look.end(child)
    look.collect(child)
    f.equal("a child that is over", ran("self/stat"), `0,${63 * HOUR_OF_TICKS}`)
    f.isWhole(look.h)
  },
  "whole CPU ticks at millisecond boundaries"(f) {
    const look = new Look(f)
    const works = worker(look.h.other, look.child())
    let before = 0
    for (const ms of [2029, 2030, 4020, 4_000_000_000]) {
      works(ms - before)
      before = ms
      const busy = Number(/^cpu {2}(\d+)/.exec(look.text("/proc/stat"))![1])
      f.equal(`${ms} ms`, busy, Math.floor(ms / MS_PER_TICK))
    }
    f.isWhole(look.h)
  },
  "the processors and the load go on after 49 days of all Workers together"(f) {
    const look = new Look(f)
    const { h } = look
    const workers = [worker(h.world, h.task), worker(h.other, look.child())]
    const load = (): number => Number(look.text("/proc/loadavg").split(" ")[0])
    const busy = (): number => Number(/^cpu {2}(\d+)/.exec(look.text("/proc/stat"))![1])
    for (const works of workers) works(24 * DAY_MS)
    clock.now += 100 * DAY_MS
    load()
    for (const days of [49, 50, 51]) {
      for (const works of workers) works(DAY_MS / 2)
      clock.now += DAY_MS / 2
      const now = load()
      f.isTrue(`a load of ${now} instead of about 2 after ${days} days`, Math.abs(now - 2) <= 0.02)
      f.equal(`all processors after ${days} days`, busy(), (days * DAY_MS) / MS_PER_TICK)
    }
    f.isWhole(look.h)
  },
  "the load is that of Linux"(f) {
    const look = new Look(f)
    const works = worker(look.h.other, look.child())
    const loads = (): readonly number[] =>
      look.text("/proc/loadavg").split(" ").slice(0, 3).map(Number)
    /** What `calc_load` makes of it, period by period. */
    const wanted = [0, 0, 0]
    const isAbout = (what: string, got: readonly number[]): void =>
      f.isTrue(
        `${what}: ${got.join(" ")} instead of about ${wanted.join(" ")}`,
        got.every((load, index) => Math.abs(load - wanted[index]!) <= 0.02),
      )
    /** So many programs run all the time, and somebody reads the load every so many seconds. */
    const goOn = (seconds: number, programs: number, every: number): void => {
      for (let second = 1; second <= seconds; second++) {
        clock.now += 1000
        works(1000 * programs)
        if (second % 5 === 0)
          for (const index of wanted.keys())
            wanted[index] =
              programs + (wanted[index]! - programs) * Math.exp(-5 / (60 * [1, 5, 15][index]!))
        if (second % every === 0) loads()
      }
    }
    // Until the beginning of a period.
    clock.now = Number(/^btime (\d+)$/m.exec(look.text("/proc/stat"))![1]) * 1000 + 10_000
    loads()
    f.equal("at first", loads().join(), "0,0,0")
    for (const [seconds, programs, every] of [
      [60, 1, 60],
      [120, 3, 7],
      [30, 0, 1],
      [600, 0, 600],
      [3600, 2, 11],
    ] as const) {
      goOn(seconds, programs, every)
      isAbout(`after ${seconds} seconds with ${programs}`, loads())
    }
    f.isWhole(look.h)
  },
  "a read goes on in the text that it began, and from any other place it begins a new one"(f) {
    const look = new Look(f)
    look.rename("before")
    const fd = look.open("/proc/self/comm")
    f.equal("the first piece", look.read(fd, 2), "be")
    look.rename("after")
    f.equal("the next one", look.read(fd, 2), "fo")
    f.equal("seek", look.program.seekTo(fd, 1), 0)
    f.equal("from another place", look.read(fd, 2), "ft")
    look.rename("later")
    f.equal("the next one there", look.read(fd), "er\n")
    f.equal("the end", look.read(fd), "")
    f.equal("close", look.program.close(fd), 0)
    f.isWhole(look.h)
  },
  "a text read in pieces is the one from before another name, and the next text has that"(f) {
    const look = new Look(f)
    const { program } = look
    const [before, after] = ["first-name", "another"]
    begins(look.h.world, look.h.task.slot, LOOK)
    look.rename(before)
    for (const [file, of] of [
      ["comm", (name: string) => `${name}\n`],
      ["stat", (name: string) => ` (${name}) `],
      ["status", (name: string) => `Name:\t${name}\n`],
      // These are the arguments, which stay.
      ["cmdline", () => "around"],
    ] as const) {
      const path = `/proc/self/${file}`
      const whole = look.text(path)
      f.isTrue(`the name in ${file}: ${whole}`, whole.includes(of(before)))
      const fd = look.open(path)
      f.isTrue(`${file} has more than one piece`, whole.length > PIECE)
      f.equal(`the first piece of ${file}`, look.read(fd, PIECE), whole.slice(0, PIECE))
      look.rename(after)
      for (let at = PIECE; at < whole.length; at += PIECE)
        f.equal(`${file} from ${at}`, look.read(fd, PIECE), whole.slice(at, at + PIECE))
      f.equal(`the end of ${file}`, look.read(fd, PIECE), "")
      f.equal(`close ${file}`, program.close(fd), 0)
      f.equal(`${file} afterwards`, look.text(path), whole.replace(of(before), of(after)))
      look.rename(before)
    }
    f.isWhole(look.h)
  },
  "a read from a place moves nothing"(f) {
    const look = new Look(f)
    const { h, program } = look
    look.rename("look")
    const fd = look.open("/proc/self/comm")
    const whole = look.text("/proc/self/comm")
    program.list([BUFFER, 2])
    f.equal("read from 1", program.readAt(fd, 1), 0)
    f.equal("what is there", asText(program.bytes.slice(BUFFER, BUFFER + 2)), whole.slice(1, 3))
    f.equal("a read after that", look.read(fd), whole)
    f.isWhole(h)
  },
  "nobody reads what is open only for writing"(f) {
    const look = new Look(f)
    const { program } = look
    f.equal("open", program.open("/proc/self/comm", Rights.WRITE), 0)
    program.list([BUFFER, ROOM])
    f.equal("read", program.read(program.opened!), Errno.BADF)
    f.isWhole(look.h)
  },
  "partly read files keep only so much memory, and each piece is right without it"(f) {
    const look = new Look(f)
    const { h, program } = look
    const { words } = h.world.kernel
    const blocks = words[G.Blocks]!
    const path = `/proc/${look.child().pid}/cmdline`
    const [first, rest] = [asText(ARGUMENTS.slice(0, 1)), asText(ARGUMENTS.slice(1))]
    const files = Array.from({ length: MANY_TEXTS }, () => look.open(path))
    f.equal(
      "the first bytes",
      files.map((fd) => look.read(fd, 1)).join(""),
      first.repeat(MANY_TEXTS),
    )
    h.as(1)
    const others = look.open(path)
    f.equal("the first byte of another process", look.read(others, 1), first)
    f.equal("its second one", look.read(others, 1), rest.slice(0, 1))
    f.equal("the rest there", look.read(others), rest.slice(1))
    f.equal("close there", program.close(others), 0)
    h.as(0)
    for (const fd of files) {
      f.equal(`the rest of ${fd}`, look.read(fd), rest)
      f.equal(`the end of ${fd}`, look.read(fd), "")
      f.equal(`close ${fd}`, program.close(fd), 0)
    }
    f.equal("blocks", words[G.Blocks], blocks)
    f.isWhole(h)
  },
  "a list that takes several steps has each name once"(f) {
    const look = new Look(f)
    for (let files = 0; files < MANY_FILES; files++) look.open("/etc/passwd")
    // The list itself is open too.
    const names = Array.from({ length: MANY_FILES + 1 }, (_, fd) => `${fd}`)
    f.equal("the names", look.names("/proc/self/fd").join(), names.join())
    f.isWhole(look.h)
  },
  "a name that is half written is not told"(f) {
    // Only this build can be stopped in the middle of a look.
    if (!answering.isStepped) return
    const look = new Look(f)
    const { h } = look
    const { at, tasks, kernel } = h.world
    const { words, memory } = kernel
    const { slot } = h.task
    const fd = look.open("/proc/self/comm")
    const row = COMMAND_BASE + slot * COMMAND_WORDS
    const [before, after] = ["before-before-b", "after-after-aft"]
    look.rename(after)
    const name = words.slice(row + C.Name, row + C.PathBytes)
    const half = name.length / 2
    const reader = new Hand(false)
    for (let step = 1; step <= STEPS_OF_LOOK; step++) {
      look.rename(before)
      words[row + C.Seq]! |= 1
      words.set(name.subarray(0, half), row + C.Name)
      let steps = 0
      const goOn = (): void => {
        if (++steps !== step) return
        words.set(name.subarray(half), row + C.Name + half)
        Atomics.add(words, row + C.Seq, 1)
      }
      reader.with(newWorker(memory, at, OTHER, tasks, goOn))
      f.equal("read", readAt(reader, fd, 0, ROOM), 0)
      f.isTrue(`it takes more than ${step} steps`, steps >= step)
      f.equal(`written to its end at step ${step}`, asText(bytesOf(reader)), `${after}\n`)
    }
    f.isWhole(h)
  },
  "a text that somebody has begun to read outlives its process"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/status`
    const whole = look.text(path)
    const fd = look.open(path)
    const { words } = look.h.world.kernel
    const blocks = words[G.Blocks]!
    const first = look.read(fd, 10)
    look.end(child)
    look.collect(child)
    f.equal("all of it", first + look.read(fd), whole)
    f.equal("a read at the end", look.read(fd), "")
    f.equal("blocks", words[G.Blocks], blocks)
    f.isWhole(look.h)
  },
}

stopClock()
still.now = () => clock.now
await chooseCore(process.env.LAB_CORE, coreFile)
const isOld = coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT
await runCases(cases, () => isOld)
