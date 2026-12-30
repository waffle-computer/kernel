/**
 * A descriptor that `O_PATH` opened on a link itself. Its name in `/proc` leads to that link and no further, also when the link is one
 * of `/proc` and leads to an open file, such as a pipe. The answers are those of Linux, with two exceptions. Linux lets the owner of any
 * file of `/proc` set its times, and here that goes only for links. And it remembers which mode the link of a closed descriptor had.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/proc-links.ts [CASE...]`.
 */
import { still } from "./still-clock.ts"
import { endProcess, setProcessWord } from "../processes.ts"
import {
  ENOTSUP,
  FT_SYMLINK,
  Open,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
} from "../../../kernel/abi/wire.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { clock, stopClock } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, runCases } from "./findings.ts"
import { GROUP, nameOf, OTHERS, Piped, USER } from "./piped.ts"
import { BUFFER } from "./program.ts"
import { access, chmod, setTimes, truncate } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"

/** Of calls that don't follow a link at the end of the path. */
const NO_FOLLOW = 0
/** What `access` asks for. */
const May = { BE_THERE: 0, RUN: 1, WRITE: 2, READ: 4 } as const
const ALL_RIGHTS = [May.BE_THERE, May.RUN, May.READ] as const
/** Linux remembers which mode the link of a descriptor had. Here the one of a closed descriptor lets nobody read it. */
const RIGHTS_WHEN_CLOSED = [May.BE_THERE, May.RUN] as const
const BOTH_NOW: number = SetTime.ATIME_NOW | SetTime.MTIME_NOW
const PROC_FILES = 0x9fa0

/** A process with descriptors that are open on links. */
class Links extends Piped {
  /** A descriptor that is open on this link itself. */
  on(link: string): number {
    const errno = this.program.open(link, 0, 0, Open.PATH, NO_FOLLOW)
    this.f.equal(`open ${link} itself`, errno, 0)
    return this.program.opened!
  }
  /** What the last `stat` or `fstat` has told, for two answers about the same file. */
  private get told(): string {
    const { facts, size } = this.program
    return JSON.stringify({ ...facts, size })
  }
  /** What each call says about `path`, the name of a descriptor that is open on a link. `itself` tells about that link. */
  isTheLink(
    what: string,
    path: string,
    itself: () => number | undefined,
    rights: readonly number[] = ALL_RIGHTS,
  ): void {
    const { f, h, program } = this
    f.equal(`${what}: the link itself`, itself(), 0)
    const { told } = this
    f.equal(`${what}: its kind`, program.facts.type, FT_SYMLINK)
    f.equal(`${what}: stat`, program.stat(path), 0)
    f.equal(`${what}: which is the link`, this.told, told)
    f.equal(`${what}: below it`, program.stat(`${path}/x`), Errno.NOTDIR)
    f.equal(`${what}: with a slash`, program.stat(`${path}/`), Errno.NOTDIR)
    for (const [flags, rights, want] of [
      [0, RIGHT_READ, Errno.LOOP],
      [0, RIGHT_WRITE, Errno.LOOP],
      [Open.CREAT, RIGHT_WRITE, Errno.LOOP],
      [Open.CREAT | Open.EXCL, RIGHT_WRITE, Errno.EXIST],
      [Open.DIRECTORY, RIGHT_READ, Errno.NOTDIR],
      [Open.DIRECTORY | Open.PATH, 0, Errno.NOTDIR],
      [Open.PATH, 0, 0],
    ] as const)
      f.equal(
        `${what}: open with ${flags} for ${rights}`,
        program.open(path, rights, 0, flags),
        want,
      )
    const again = program.opened!
    f.equal(`${what}: fstat of the new one`, program.fstat(again), 0)
    f.equal(`${what}: which has the link too`, this.told, told)
    f.equal(`${what}: close it`, program.close(again), 0)
    for (const wanted of rights)
      f.equal(`${what}: access for ${wanted}`, access(h, path, wanted), 0)
    f.equal(`${what}: truncate`, truncate(h, path, 0), Errno.INVAL)
  }
}
const isAllInRust = (f: Findings, h: Hand): void =>
  isInRust(
    f,
    h,
    "path_filestat_ext",
    "fd_filestat_ext",
    "path_open_mode",
    "path_access",
    "path_truncate",
    "path_statfs",
    "path_filestat_set_mode",
    "path_filestat_set_times",
    "inotify_add_watch",
  )

const cases: Readonly<Record<string, Case>> = {
  "the name of a descriptor that is open on a link leads to that link"(f) {
    const all = new Links(f)
    const { h, program, reads } = all
    for (const link of ["/l1", "/proc/self/cwd", "/proc/self/exe", nameOf(reads)]) {
      const fd = all.on(link)
      all.isTheLink(link, nameOf(fd), () => program.lstat(link))
      f.equal(`${link}: close`, program.close(fd), 0)
      f.equal(`${link}: stat then`, program.stat(nameOf(fd)), Errno.NOENT)
      f.equal(`${link}: open then`, program.open(nameOf(fd)), Errno.NOENT)
    }
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "and so it does when what that link leads to is closed, or something else has its number"(f) {
    const all = new Links(f)
    const { h, program, reads, writes } = all
    const link = all.on(nameOf(writes))
    f.equal("close one end", program.close(writes), 0)
    // Whatever is opened meanwhile gets this lower number, and not the one that the link is about.
    f.equal("close the other end", program.close(reads), 0)
    all.isTheLink("closed", nameOf(link), () => program.fstat(link), RIGHTS_WHEN_CLOSED)
    f.equal("a file", program.open("/etc/passwd"), 0)
    f.equal("another file", program.open("/etc/passwd"), 0)
    f.equal("which has the number of the first end", program.opened, writes)
    all.isTheLink("given away", nameOf(link), () => program.lstat(nameOf(writes)))
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "the link of another process is one too, and stays one after its end"(f) {
    const all = new Links(f)
    const { h, program, reads } = all
    const child = childOf(h, h.task)
    const link = nameOf(reads, child.pid)
    const fd = all.on(link)
    all.isTheLink("while it runs", nameOf(fd), () => program.lstat(link))
    f.equal("the pipe itself", program.stat(link), 0)
    f.isTrue("which is no link", program.facts.type !== FT_SYMLINK)
    endProcess(h.world.kernel, child.slot, 0)
    all.isTheLink("after its end", nameOf(fd), () => program.fstat(fd), RIGHTS_WHEN_CLOSED)
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "the link of a descriptor lets its owner do what the descriptor may, and nothing for one of O_PATH"(
    f,
  ) {
    const all = new Links(f)
    const { h, program, reads, writes } = all
    const both = program.eventfd(1)!
    for (const [fd, mode, allowed] of [
      [reads, 0o500, [May.RUN, May.READ]],
      [writes, 0o300, [May.RUN, May.WRITE]],
      [both, 0o700, [May.RUN, May.WRITE, May.READ]],
      [all.on("/l1"), 0, []],
      [all.on(nameOf(reads)), 0, []],
    ] as const) {
      const link = nameOf(fd)
      f.equal(`lstat ${link}`, program.lstat(link), 0)
      f.equal(`${link}: its mode`, program.facts.mode.toString(8), mode.toString(8))
      for (const wanted of [May.RUN, May.WRITE, May.READ]) {
        const isAllowed = (allowed as readonly number[]).includes(wanted)
        f.equal(
          `${link}: access for ${wanted}`,
          access(h, link, wanted, NO_FOLLOW),
          isAllowed ? 0 : Errno.ACCES,
        )
      }
    }
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "statfs tells the filesystem of that link, and not of the pipe behind it"(f) {
    const all = new Links(f)
    const { h, program, reads } = all
    const kindOf = (path: string): number => {
      f.equal(`statfs ${path}`, program.statfs(path), 0)
      return program.view.getUint32(BUFFER, true)
    }
    const stored = kindOf("/etc/passwd")
    f.isTrue("a pipe is not in proc", kindOf(nameOf(reads)) !== PROC_FILES)
    f.equal("a link of the store", kindOf(nameOf(all.on("/l1"))), stored)
    f.equal("the link of a pipe", kindOf(nameOf(all.on(nameOf(reads)))), PROC_FILES)
    f.equal("that of a directory", kindOf(nameOf(all.on("/proc/self/cwd"))), PROC_FILES)
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "nobody changes the mode of a link in proc, and only its owner gives it times"(f) {
    const all = new Links(f)
    const { h, program, reads } = all
    const links = ["/proc/self/cwd", nameOf(reads)]
    const names = links.map((link) => [link, nameOf(all.on(link))] as const)
    for (const uid of [USER, 0]) {
      all.become(uid, GROUP)
      for (const [link, name] of names) {
        f.equal(`${uid}: the mode of ${link}`, chmod(h, link, 0o600, NO_FOLLOW), ENOTSUP)
        f.equal(`${uid}: by its descriptor`, chmod(h, name, 0o600), ENOTSUP)
        f.equal(`${uid}: its times`, setTimes(h, link, undefined, NO_FOLLOW), 0)
        f.equal(`${uid}: by its descriptor`, setTimes(h, name), 0)
        f.equal(`${uid}: that it is now`, setTimes(h, name, BOTH_NOW, FOLLOW), 0)
      }
    }
    all.become(USER, GROUP)
    const child = childOf(h, h.task)
    const [open, works] = [all.on(nameOf(reads, child.pid)), all.on(`/proc/${child.pid}/cwd`)]
    setProcessWord(h.world.kernel, child.slot, P.Uid, OTHERS)
    for (const [link, now] of [
      [open, Errno.ACCES],
      [works, 0],
    ] as const) {
      f.equal("the mode of somebody else's", chmod(h, nameOf(link), 0o600), ENOTSUP)
      f.equal("its times", setTimes(h, nameOf(link)), Errno.PERM)
      f.equal("that it is now", setTimes(h, nameOf(link), BOTH_NOW), now)
    }
    f.equal("of a file", chmod(h, "/proc/self/status", 0o600), Errno.PERM)
    f.equal(
      "its times, which Linux lets its owner set",
      setTimes(h, "/proc/self/status"),
      Errno.PERM,
    )
    f.equal("the pipe", program.fstat(reads), 0)
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "root owns `/proc/self`, and nobody else gives it a time of their choice"(f) {
    const all = new Links(f)
    const { h } = all
    const name = nameOf(all.on("/proc/self"))
    for (const [uid, given] of [
      [USER, Errno.PERM],
      [0, 0],
    ] as const) {
      all.become(uid, GROUP)
      f.equal(`${uid}: its times`, setTimes(h, "/proc/self", undefined, NO_FOLLOW), given)
      f.equal(`${uid}: by its descriptor`, setTimes(h, name), given)
      f.equal(`${uid}: that it is now`, setTimes(h, "/proc/self", BOTH_NOW, NO_FOLLOW), 0)
      f.equal(`${uid}: by its descriptor`, setTimes(h, name, BOTH_NOW), 0)
    }
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "not even root runs a link whose mode lets nobody run it"(f) {
    const all = new Links(f)
    const { h, reads } = all
    const nameOnly = nameOf(all.on("/l1"))
    all.become(0, GROUP)
    for (const [path, run] of [
      [nameOnly, Errno.ACCES],
      [nameOf(reads), 0],
      ["/proc/self", 0],
      ["/proc/self/fd", 0],
      ["/proc/self/status", Errno.ACCES],
    ] as const) {
      f.equal(`run ${path}`, access(h, path, May.RUN, NO_FOLLOW), run)
      f.equal(`run and read ${path}`, access(h, path, May.RUN | May.READ, NO_FOLLOW), run)
      f.equal(`read and write ${path}`, access(h, path, May.READ | May.WRITE, NO_FOLLOW), 0)
    }
    isAllInRust(f, h)
    f.isWhole(h)
  },
  "a watch on that link is one on a link"(f) {
    const all = new Links(f)
    const { h, program, reads } = all
    const fd = program.inotify()!
    const link = nameOf(all.on(nameOf(reads)))
    f.equal("the pipe", program.observe(fd, nameOf(reads), Change.READ), 1)
    f.isTrue("the link", program.observe(fd, link, Change.READ)! > 0)
    isAllInRust(f, h)
    f.isWhole(h)
  },
}

stopClock()
still.now = () => clock.now
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
