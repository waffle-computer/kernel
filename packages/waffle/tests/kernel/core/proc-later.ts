/**
 * Of whom `/proc` speaks later: when a process has another program, when somebody else has its number, and when others look.
 * The answers are those of Linux. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/proc-later.ts [CASE...]`.
 */
import { still } from "./still-clock.ts"
import { setProcessWord, endProcess } from "../processes.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import {
  COMMAND_BASE,
  COMMAND_WORDS,
  Errno,
  F,
  G,
  P,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { HandleField } from "../core.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { C, type Runs } from "../../../kernel/tables/commands.ts"
import { answering, clock, newWorker, OTHER, stopClock } from "../world.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, runCases } from "./findings.ts"
import { ARGUMENTS, LOOK, Look } from "./proc-look.ts"
import { asText } from "./proc-scene.ts"
import { Program } from "./program.ts"
import { chdir, fchdir, identityOf, link, mkdir, stat, symlink, unlink } from "./programs.ts"
import { NEXT, START, thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const GONE = "/ (deleted)"
/** A file for whoever has to be a program, and another one. Nobody reads what is in them. */
const [PROGRAM, OTHER_PROGRAM] = ["/etc/passwd", "/open/a"]
const [USER, GROUP] = [1000, 100]
/** What a path and arguments have in the table together. */
const TEXT_BYTES = (COMMAND_WORDS - C.Text) * Int32Array.BYTES_PER_ELEMENT
/** A look at a link is over after fewer steps, when nobody writes. */
const STEPS_OF_LOOK = 60

const runs = (path: string, more: Partial<Runs> = {}): Runs => ({ ...LOOK, path, ...more })
const exeOf = ({ pid }: Task): string => `/proc/${pid}/exe`

/** The next process or thread would get this number, if nobody has it. */
function comesNext({ words }: Look["h"]["world"]["kernel"], pid: number): void {
  words[G.PidsAgain] = 1
  words[G.NextPid] = pid
}
/** Closes a file about somebody who is gone. Until then nobody gets the number, and afterwards the next one does. */
function givesBack(f: Findings, look: Look, what: string, pid: number, close: () => unknown): void {
  const { kernel } = look.h.world
  comesNext(kernel, pid)
  const other = look.child()
  f.isTrue(`${what}: another process has the number ${pid}`, other.pid !== pid)
  f.equal(`${what}: its directory`, look.program.stat(`/proc/${pid}`), Errno.NOENT)
  // It has all files of its parent.
  look.ends(other)
  f.equal(`close ${what}`, close(), 0)
  comesNext(kernel, pid)
  const next = look.child()
  f.equal(`${what}: the number afterwards`, next.pid, pid)
  look.ends(next)
}

const cases: Readonly<Record<string, Case>> = {
  "nobody gets the number of a process while a file about it is open"(f) {
    const look = new Look(f)
    const { program } = look
    for (const [name, how] of [
      ["", { flags: Open.DIRECTORY }],
      ["/status", {}],
      ["/fd", { flags: Open.DIRECTORY }],
      ["/exe", { flags: Open.PATH, nofollow: true }],
      ["/task", { flags: Open.DIRECTORY }],
    ] as const) {
      const child = look.child()
      const path = `/proc/${child.pid}${name}`
      const fd = look.open(path, how)
      look.ends(child)
      givesBack(f, look, path, child.pid, () => {
        if (name === "/status") {
          program.list([0, 1])
          f.equal("read", program.read(fd), Errno.SRCH)
        }
        f.equal(`what ${path} is called`, program.readlink(`/proc/self/fd/${fd}`), GONE)
        return program.close(fd)
      })
    }
    f.isWhole(look.h)
  },
  "nor while somebody works in its directory"(f) {
    const look = new Look(f)
    const { h, program } = look
    const child = look.child()
    f.equal("chdir", chdir(h, `/proc/${child.pid}`), 0)
    look.ends(child)
    const root = look.open("/", { flags: Open.DIRECTORY })
    givesBack(f, look, "the directory", child.pid, () => {
      f.equal("a name in it", program.stat("status"), Errno.SRCH)
      f.equal("where it is", program.readlink("/proc/self/cwd"), GONE)
      return fchdir(h, root)
    })
    f.isWhole(h)
  },
  "nor that of a thread, or of one under which another was found"(f) {
    const look = new Look(f)
    const child = look.child()
    const { kernel } = look.h.world
    const [first, second] = [thread(look.h, child, true), thread(look.h, child, true)]
    const [one, other] = [first, second].map((row) => kernel.proc(row, P.Pid)) as [number, number]
    const under = look.open(`/proc/${one}/task/${other}`, { flags: Open.DIRECTORY })
    endProcess(kernel, first, THREAD_OVER)
    givesBack(f, look, "the thread above it", one, () => look.program.close(under))
    const own = look.open(`/proc/${child.pid}/task/${other}/comm`)
    endProcess(kernel, second, THREAD_OVER)
    givesBack(f, look, "its own", other, () => look.program.close(own))
    f.isWhole(look.h)
  },
  "a file about the machine or about somebody else holds no number"(f) {
    const look = new Look(f)
    const stranger = look.child()
    for (const path of ["/proc/uptime", "/proc", `/proc/${stranger.pid}/status`, PROGRAM])
      look.open(path)
    const child = look.child()
    look.ends(child)
    comesNext(look.h.world.kernel, child.pid)
    f.equal("the number", look.child().pid, child.pid)
    f.isWhole(look.h)
  },
  "the program of a process is the file that its path led to when it began"(f) {
    const look = new Look(f)
    const { h, program } = look
    const { kernel } = h.world
    const child = look.child()
    const seen = new Program(h)
    seen.by = child
    f.equal("symlink", symlink(h, PROGRAM, "/open/link"), 0)
    f.equal("symlink", symlink(h, OTHER_PROGRAM, "/open/other"), 0)
    h.world.programs.runs(h.task.slot, runs("/open/other"))
    h.world.programs.runs(child.slot, runs("/open/link"))
    const isProgram = (when: string): void => {
      f.equal(`for others ${when}`, program.readlink(exeOf(child)), PROGRAM)
      f.equal(`for itself ${when}`, seen.readlink("/proc/self/exe"), PROGRAM)
      const [led, wanted] = [exeOf(child), PROGRAM].map((path) => {
        f.equal(`stat of ${path} ${when}`, stat(h, path), 0)
        return identityOf(h)
      })
      f.equal(`where it leads ${when}`, led, wanted)
      f.equal(`arguments ${when}`, look.text(`/proc/${child.pid}/cmdline`), asText(ARGUMENTS))
      f.equal(`name ${when}`, look.text(`/proc/${child.pid}/comm`), "look\n")
    }
    isProgram("by a link")
    f.equal("unlink", unlink(h, "/open/link"), 0)
    f.equal("symlink", symlink(h, OTHER_PROGRAM, "/open/link"), 0)
    isProgram("when the link leads elsewhere")
    for (let again = 1; again <= 2; again++) {
      h.world.programs.runs(child.slot, runs("/proc/self/exe"))
      isProgram(`by /proc/self/exe, ${again}`)
    }
    h.world.seat.proc = child
    const fd = h.open(PROGRAM)
    h.world.seat.proc = h.world.tasks[0]!
    h.world.programs.runs(child.slot, runs(OTHER_PROGRAM))
    h.world.programs.runs(child.slot, runs(`/proc/self/fd/${fd}`))
    isProgram("by a descriptor")
    // TypeScript opens some files, and notes no name then.
    const { at, words } = h.world
    const handle = kernel.fileWord(kernel.file(child.slot, fd), F.Target)
    words[at.base + at.handle + handle * HandleField.WORDS + HandleField.DIR_AT] = 0
    h.world.programs.runs(child.slot, runs(OTHER_PROGRAM))
    h.world.programs.runs(child.slot, runs(`/proc/self/fd/${fd}`))
    isProgram("by a descriptor without a noted name")
    f.isWhole(h)
  },
  "so is that of a process whose other threads have to leave first"(f) {
    const look = new Look(f)
    const { h } = look
    const { kernel } = h.world
    const child = look.child()
    h.world.programs.runs(child.slot, runs(PROGRAM))
    const other = thread(h, child, true)
    h.world.programs.replace(child.slot, START, { ...NEXT, path: "/proc/self/exe" })
    f.isTrue("another thread is there", kernel.proc(other, P.Kill) !== 0)
    f.equal("its program", look.program.readlink(exeOf(child)), PROGRAM)
    f.equal("the name", look.text(`/proc/${child.pid}/comm`), "next\n")
    f.isWhole(h)
  },
  "a program without a name says so, and leads nowhere"(f) {
    const look = new Look(f)
    const { h, program } = look
    const fd = look.open("/open/a")
    f.equal("a second name", link(h, "/open/a", "/open/again"), 0)
    f.equal("unlink", unlink(h, "/open/a"), 0)
    h.world.programs.runs(h.task.slot, runs(`/proc/self/fd/${fd}`))
    f.equal("when its name is gone", program.readlink("/proc/self/exe"), GONE)
    f.equal("stat", program.stat("/proc/self/exe"), Errno.NOENT)
    h.world.programs.runs(h.task.slot, runs("/open/again"))
    f.equal("with the other name", program.readlink("/proc/self/exe"), "/open/again")
    f.equal("unlink", unlink(h, "/open/again"), 0)
    f.equal("removed later", program.readlink("/proc/self/exe"), "/open/again (deleted)")
    const like = "/open/x(deleted)"
    f.equal("a name like that", link(h, PROGRAM, like), 0)
    h.world.programs.runs(h.task.slot, runs(like))
    f.equal("unlink", unlink(h, like), 0)
    f.equal("removed too", program.readlink("/proc/self/exe"), `${like} (deleted)`)
    f.isWhole(h)
  },
  "a path that leads nowhere stays, and what has no room is cut off"(f) {
    const look = new Look(f)
    const { h, program } = look
    const { kernel } = h.world
    const [name, long] = ["n".repeat(200), new Uint8Array(2 * TEXT_BYTES).fill(65)]
    const row = (COMMAND_BASE + h.task.slot * COMMAND_WORDS) * Int32Array.BYTES_PER_ELEMENT
    const text = new Uint8Array(kernel.words.buffer, kernel.words.byteOffset + row + C.Text * 4)
    const isNoted = (path: string, args: Uint8Array): void => {
      const wanted = (path + asText(args)).slice(0, TEXT_BYTES)
      f.equal(`beside ${path}`, asText(text.slice(0, wanted.length)), wanted)
      const read = look.text("/proc/self/cmdline")
      f.equal(`arguments of ${path}`, read, wanted.slice(path.length))
    }
    h.world.programs.runs(h.task.slot, runs("/open/nowhere", { args: long }))
    isNoted("/open/nowhere", long)
    f.equal("nowhere", program.readlink("/proc/self/exe"), "/open/nowhere (deleted)")
    let deep = "/open"
    for (let count = 0; count < 3; count++) {
      deep += `/${name}`
      f.equal("mkdir", mkdir(h, deep), 0)
    }
    f.equal("symlink", symlink(h, deep, "/open/deep"), 0)
    f.equal("a program there", link(h, PROGRAM, `${deep}/program`), 0)
    h.world.programs.runs(h.task.slot, runs("/open/deep/program", { args: ARGUMENTS }))
    isNoted("/open/deep/program", ARGUMENTS)
    f.equal("far below", program.readlink("/proc/self/exe"), `${deep}/program`)
    h.world.programs.runs(h.task.slot, runs("/open/again/../again", { args: long }))
    f.equal("a second name", link(h, PROGRAM, "/open/again"), 0)
    h.world.programs.runs(h.task.slot, runs("//open/./again", { args: long }))
    isNoted("/open/again", long)
    f.isWhole(h)
  },
  "a process that loses its program during a look has none"(f) {
    // Only this build can be stopped in the middle of a look, and only somebody without the lock can change this then.
    if (!answering.isStepped) return
    const look = new Look(f)
    const { h } = look
    const { at, tasks, kernel } = h.world
    const path = COMMAND_BASE + h.task.slot * COMMAND_WORDS + C.PathBytes
    const answers = new Set<number>()
    for (let step = 1; step <= STEPS_OF_LOOK; step++) {
      h.world.programs.runs(h.task.slot, runs(PROGRAM))
      let steps = 0
      const loses = (): void => {
        if (++steps === step) kernel.words[path] = 0
      }
      const reader = new Hand(false)
      reader.with(newWorker(kernel.memory, at, OTHER, tasks, loses))
      const answer = stat(reader, "/proc/self/exe")
      answers.add(answer)
      f.isTrue(`at step ${step}: ${answer}`, answer === 0 || answer === StoreErrno.NOENT)
      isInRust(f, reader, "path_filestat_ext")
    }
    f.equal("the answers", Array.from(answers).toSorted().join(), `0,${StoreErrno.NOENT}`)
    f.isWhole(h)
  },
  "where the links of a process lead is for its user and its group"(f) {
    const look = new Look(f)
    const { h, program } = look
    const { kernel } = h.world
    look.open(PROGRAM)
    const child = look.child()
    for (const { slot } of [h.task, child]) h.world.programs.runs(slot, runs(PROGRAM))
    setProcessWord(kernel, child.slot, P.Uid, USER)
    setProcessWord(kernel, child.slot, P.Gid, GROUP)
    const path = (name: string): string => `/proc/${child.pid}/${name}`
    const works = String(program.readlink("/proc/self/cwd"))
    for (const { uid, gid, looks, lists } of [
      { uid: USER, gid: GROUP, looks: 0, lists: 0 },
      { uid: USER, gid: GROUP + 1, looks: Errno.ACCES, lists: 0 },
      { uid: USER + 1, gid: GROUP, looks: Errno.ACCES, lists: Errno.ACCES },
      { uid: USER + 1, gid: GROUP + 1, looks: Errno.ACCES, lists: Errno.ACCES },
      { uid: 0, gid: GROUP + 1, looks: 0, lists: 0 },
    ]) {
      const who = `${uid}:${gid}`
      setProcessWord(kernel, h.task.slot, P.Uid, uid)
      setProcessWord(kernel, h.task.slot, P.Gid, gid)
      for (const [name, leads] of [
        ["exe", PROGRAM],
        ["cwd", works],
        ["root", "/"],
        ["fd/0", PROGRAM],
      ] as const) {
        const wanted = looks === 0 ? leads : looks
        const isHidden = name === "fd/0" && lists !== 0
        f.equal(`${who}: what ${name} says`, program.readlink(path(name)), wanted)
        f.equal(`${who}: stat ${name}`, program.stat(path(name)), looks)
        f.equal(
          `${who}: ${name} itself`,
          h.stat(path(name), { nofollow: true }),
          isHidden ? -lists : 0,
        )
      }
      f.equal(`${who}: list`, Math.min(h.open(path("fd"), { flags: Open.DIRECTORY }), 0), -lists)
      f.equal(`${who}: write its name`, Math.min(h.open(path("comm"), { write: true }), 0), -lists)
      f.equal(`${who}: its own program`, program.readlink("/proc/self/exe"), PROGRAM)
    }
    f.isWhole(h)
  },
}

stopClock()
still.now = () => clock.now
await chooseCore(process.env.LAB_CORE, coreFile)
const isOld = coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT
await runCases(cases, () => isOld)
