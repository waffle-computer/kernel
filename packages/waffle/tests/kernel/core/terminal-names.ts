/**
 * The names of terminals and what was opened by them, as Linux has it: they tell the same file, its rights are those of the terminal,
 * and a side has a name only while somebody has its master.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/terminal-names.ts [CASE...]`.
 */
import { setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FT_CHAR, Open, ENXIO } from "../../../kernel/abi/wire.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { devices } from "../../../kernel/core/install/image-in-rust.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { May, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { PTMX, PTY_MAJOR, Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, runCases } from "./findings.ts"
import { makeForPage, makeTerminal, openSide, takeRest, terminalWord } from "./page-terminals.ts"
import { coreOf, pageBeside, pageProcess } from "./page-world.ts"
import { Program } from "./program.ts"
import { Rights } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const [OWN, NEW, FOLDER] = ["/dev/tty", "/dev/ptmx", "/dev/pts"] as const
const [FIRST_SIDE, SECOND_SIDE, INNER] = [`${FOLDER}/0`, `${FOLDER}/1`, `${FOLDER}/ptmx`] as const
const CONSOLE_NAME = "/dev/console"
/** The group of all terminals, and a user of programs who is in none of the groups here. */
const [TTY, USER] = [5, 1000] as const
const [FOR_ALL, ITS_OWN, READABLE] = [0o666, 0o620, 0o644] as const
/** The type of a file and the bit for its group, as C has them above the permissions. */
const [OF_A_FILE, SET_GROUP] = [0o100000, 0o2000] as const
/** More than any terminal holds of what was printed. */
const OUT_RING = 32_768
const [READ_WRITE, ANY] = [May.READ | May.WRITE, 0] as const
const CALLS = ["path_filestat_ext", "fd_filestat_ext", "path_access", "path_readlink"] as const
const CHANGES = ["path_filestat_set_mode", "fd_filestat_set_mode"] as const

/** A program in a session of its own, with the names that a system has in `/dev`. */
function scene(): readonly [h: Hand, program: Program] {
  const h = new Hand(false)
  const { root } = h.world
  h.addProc()
  // The small kernel has one that is root's alone, and a device that is there keeps its owner.
  const gone = root.unlink(OWN)
  if (gone !== 0) throw new Error(`remove ${OWN}: ${gone}`)
  h.world.make(devices())
  root.device(CONSOLE_NAME, CONSOLE)
  const program = new Program(h)
  program.by = childOf(h, h.task, WORKER)
  h.world.by.beginSession(program.by)
  return [h, program]
}
function isGood(f: Findings, h: Hand, ...others: readonly string[]): void {
  f.isWhole(h)
  isInRust(f, h, ...CALLS, ...others)
}
/** From now on the program belongs to this user and group. */
function becomes({ h, by }: Program, uid: number, gid = uid): void {
  setProcessWord(h.world.kernel, by!.slot, P.Uid, uid)
  setProcessWord(h.world.kernel, by!.slot, P.Gid, gid)
}
/** What a program can compare after `stat` or `fstat`, in one line. */
function told(program: Program, answer: number | undefined): string {
  if (answer !== 0) return `errno ${answer}`
  const { file, type, links, mode, uid, gid, device } = program.facts
  return `${file} type ${type} links ${links} mode ${mode.toString(8)} of ${uid}:${gid} device ${device.toString(16)}`
}
/** The same by the name, by a descriptor, and by the name of the descriptor in `/proc`. Answers which file it is. */
function agree(f: Findings, program: Program, name: string, fd: number): string {
  const said = told(program, program.stat(name))
  const { file } = program.facts
  f.equal(`fstat of ${name}`, told(program, program.fstat(fd)), said)
  const link = `/proc/self/fd/${fd}`
  f.equal(`stat by the descriptor of ${name}`, told(program, program.stat(link)), said)
  f.equal(`what the descriptor of ${name} is called`, program.readlink(link), name)
  return file
}
/** That `stat` tells this of the rights and the device. */
function has(
  f: Findings,
  program: Program,
  name: string,
  want: { readonly mode: number; readonly owner: string; readonly device: number },
): void {
  f.equal(`stat of ${name}`, program.stat(name), 0)
  const { type, mode, uid, gid, device } = program.facts
  f.equal(`the type of ${name}`, type, FT_CHAR)
  f.equal(`the mode of ${name}`, mode.toString(8), want.mode.toString(8))
  f.equal(`the owner of ${name}`, `${uid}:${gid}`, want.owner)
  f.equal(`the device ${name}`, device, want.device)
}
function opens(
  f: Findings,
  program: Program,
  name: string,
  flags = 0,
  rights = Rights.BOTH,
): number {
  f.equal(`open ${name}`, program.open(name, rights, 0, flags), 0)
  return program.opened!
}
/** The names that a directory has now, in their order, each only when `lstat` tells the number that is listed. */
function listed(f: Findings, program: Program, folder: string): string {
  const fd = opens(f, program, folder, Open.DIRECTORY, Rights.LIST)
  const names = program.names(fd)
  f.equal(`close ${folder}`, program.close(fd), 0)
  if (typeof names !== "object") return `errno ${names}`
  for (const [name, file] of names) {
    if (name.startsWith(".")) continue
    f.equal(`lstat of ${name} in ${folder}`, program.lstat(`${folder}/${name}`), 0)
    f.equal(`the number of ${name}`, Number(program.facts.file.split(":")[1]), file)
  }
  return Array.from(names.keys()).join(" ")
}

const cases: Readonly<Record<string, Case>> = {
  "each name leads to what a program opens by it"(f) {
    const [h, program] = scene()
    becomes(program, USER)
    const [master, unnamed] = program.terminal(PtyFlag.NOCTTY)
    const side = opens(f, program, FIRST_SIDE)
    const own = opens(f, program, OWN)
    const mine = `${USER}:${TTY}`
    has(f, program, FIRST_SIDE, { mode: ITS_OWN, owner: mine, device: PTY_MAJOR })
    has(f, program, OWN, { mode: FOR_ALL, owner: `0:${TTY}`, device: Device.TTY })
    has(f, program, NEW, { mode: FOR_ALL, owner: `0:${TTY}`, device: PTMX })
    const files = [
      agree(f, program, FIRST_SIDE, side),
      agree(f, program, OWN, own),
      agree(f, program, NEW, master),
    ]
    f.equal("a side without a name", agree(f, program, FIRST_SIDE, unnamed), files[0])
    f.equal("a copy", agree(f, program, OWN, program.dup(own, 0)!), files[1])
    const second = opens(f, program, NEW)
    f.equal("another master", agree(f, program, NEW, second), files[2])
    f.equal("unlock", program.ioctl(second, Ioctl.TIOCSPTLCK, new Uint8Array(4)), 0)
    files.push(agree(f, program, SECOND_SIDE, opens(f, program, SECOND_SIDE, Open.NOCTTY)))
    f.equal("how many files these are", new Set(files).size, files.length)
    isGood(f, h, "path_open_mode")
  },
  "the names in a folder are those of terminals that have a master, with the numbers that `stat` tells"(
    f,
  ) {
    const [h, program] = scene()
    f.equal("no terminal", listed(f, program, FOLDER), ". .. ptmx")
    const [first] = program.terminal(PtyFlag.NOCTTY)
    const second = opens(f, program, NEW)
    f.equal("one that is still locked too", listed(f, program, FOLDER), ". .. ptmx 0 1")
    f.equal("close the first master", program.close(first), 0)
    f.equal("the other one", listed(f, program, FOLDER), ". .. ptmx 1")
    f.equal("close the second master", program.close(second), 0)
    f.equal("no terminal any more", listed(f, program, FOLDER), ". .. ptmx")
    f.isTrue("the usual names", listed(f, program, "/dev").includes("null"))
    isGood(f, h, "path_open_mode", "fd_readdir")
  },
  "a side without a master has no name, and tells what it told before"(f) {
    const [h, program] = scene()
    const [master, side] = program.terminal(PtyFlag.NOCTTY)
    const before = told(program, program.fstat(side))
    const path = opens(f, program, FIRST_SIDE, Open.PATH)
    f.equal("a mere name", told(program, program.fstat(path)), before)
    f.equal("close the master", program.close(master), 0)
    for (const name of [FIRST_SIDE, SECOND_SIDE]) {
      f.equal(`stat of ${name}`, program.stat(name), Errno.NOENT)
      f.equal(`access of ${name}`, program.access(name), Errno.NOENT)
      f.equal(`open ${name}`, program.open(name, Rights.BOTH), Errno.NOENT)
      f.equal(`the mere name ${name}`, program.open(name, 0, 0, Open.PATH), Errno.NOENT)
    }
    f.equal("fstat", told(program, program.fstat(side)), before)
    f.equal("stat by the descriptor", told(program, program.stat(`/proc/self/fd/${side}`)), before)
    f.equal("the link", program.readlink(`/proc/self/fd/${side}`), FIRST_SIDE)
    isGood(f, h, "path_open_mode")
  },
  "whom a terminal belongs to decides who may use it"(f) {
    const [h, program] = scene()
    const [, side] = program.terminal(PtyFlag.NOCTTY)
    const link = `/proc/self/fd/${side}`
    const { ACCES } = Errno
    const { READ, WRITE, SEARCH } = May
    const answers = (
      who: string,
      want: readonly (readonly [may: number, errno: number])[],
    ): void => {
      for (const [may, errno] of want)
        for (const name of [FIRST_SIDE, link])
          f.equal(`${who} wants ${may} of ${name}`, program.access(name, may), errno)
    }
    const tries = (who: string, reads: number, writes: number, both: number): void => {
      const ways = [
        [Rights.READ, reads],
        [Rights.WRITE, writes],
        [Rights.BOTH, both],
      ] as const
      for (const [rights, errno] of ways)
        f.equal(
          `${who} opens it, ${Rights[rights]}`,
          program.open(FIRST_SIDE, rights, 0, Open.NOCTTY),
          errno,
        )
    }
    answers("root", [
      [ANY, 0],
      [READ_WRITE, 0],
      [SEARCH, ACCES],
    ])
    tries("root", 0, 0, 0)
    becomes(program, USER, TTY)
    answers("its group", [
      [ANY, 0],
      [WRITE, 0],
      [READ, ACCES],
      [READ_WRITE, ACCES],
    ])
    tries("its group", ACCES, 0, ACCES)
    becomes(program, USER)
    answers("somebody else", [
      [ANY, 0],
      [WRITE, ACCES],
      [READ, ACCES],
    ])
    tries("somebody else", ACCES, ACCES, ACCES)
    f.equal("a mere name", program.open(FIRST_SIDE, 0, 0, Open.PATH), 0)
    for (const name of [OWN, NEW])
      f.equal(`somebody else and ${name}`, program.access(name, READ_WRITE), 0)
    f.equal("the inner one", program.access(INNER, READ), ACCES)
    f.equal("open the inner one", program.open(INNER, Rights.BOTH), ACCES)
    isGood(f, h, "path_open_mode")
  },
  "a terminal has a mode, which its owner changes by its name or by a descriptor"(f) {
    const [h, program] = scene()
    becomes(program, USER)
    const [master, side] = program.terminal(PtyFlag.NOCTTY)
    const says = (what: string, mode: number): void => {
      for (const ask of [() => program.stat(FIRST_SIDE), () => program.fstat(side)]) {
        f.equal(what, ask(), 0)
        f.equal(`the mode, ${what}`, program.facts.mode.toString(8), mode.toString(8))
      }
    }
    says("a new one", ITS_OWN)
    f.equal("nobody may use it", program.chmod(FIRST_SIDE, 0), 0)
    says("without permissions", 0)
    f.equal("open it then", program.open(FIRST_SIDE, Rights.READ, 0, Open.NOCTTY), Errno.ACCES)
    f.equal("print where it is open", program.writeText(side, "hello"), 0)
    f.equal("everybody may read it", program.fchmod(side, READABLE), 0)
    says("for readers", READABLE)
    f.equal("a type in front of it", program.chmod(FIRST_SIDE, OF_A_FILE | ITS_OWN), 0)
    says("without the type", ITS_OWN)
    f.equal("the bit of another group", program.chmod(FIRST_SIDE, SET_GROUP | READABLE), 0)
    says("without that bit", READABLE)
    becomes(program, USER, TTY)
    f.equal("the bit of its group", program.chmod(FIRST_SIDE, SET_GROUP | READABLE), 0)
    says("with that bit", SET_GROUP | READABLE)
    becomes(program, USER + 1)
    f.equal("somebody else by its name", program.chmod(FIRST_SIDE, FOR_ALL), Errno.PERM)
    f.equal("somebody else by a descriptor", program.fchmod(side, FOR_ALL), Errno.PERM)
    becomes(program, 0)
    f.equal("root", program.chmod(FIRST_SIDE, FOR_ALL), 0)
    says("for all", FOR_ALL)
    isGood(f, h, ...CHANGES)
    f.equal("close the master", program.close(master), 0)
    f.equal("chmod without a name", program.chmod(FIRST_SIDE, ITS_OWN), Errno.NOENT)
    f.equal("fchmod without a name", program.fchmod(side, READABLE), 0)
    f.equal("fstat without a name", program.fstat(side), 0)
    f.equal("the mode without a name", program.facts.mode, READABLE)
    f.equal("close the side", program.close(side), 0)
    program.terminal(PtyFlag.NOCTTY)
    f.equal("the next one with this number", program.stat(FIRST_SIDE), 0)
    f.equal("the mode of the next one", program.facts.mode, ITS_OWN)
    isGood(f, h, ...CHANGES)
  },
  "nobody changes the mode of `/dev/tty` or `/dev/ptmx` by a descriptor"(f) {
    const [h, program] = scene()
    const [master] = program.terminal(0)
    const own = opens(f, program, OWN)
    for (const fd of [master, own]) f.equal("root", program.fchmod(fd, 0), Errno.ROFS)
    becomes(program, USER)
    for (const fd of [master, own]) f.equal("a user", program.fchmod(fd, 0), Errno.PERM)
    for (const name of [NEW, OWN]) f.equal(name, program.chmod(name, 0), Errno.PERM)
    has(f, program, FIRST_SIDE, { mode: ITS_OWN, owner: `0:${TTY}`, device: PTY_MAJOR })
    isGood(f, h, ...CHANGES)
  },
  "a terminal that the page has made has the usual mode, until somebody changes it"(f) {
    const [h, program] = scene()
    const { kernel } = h.world
    const made = makeTerminal(kernel)
    f.equal("its number", made, 0)
    const want = { mode: ITS_OWN, owner: `0:${TTY}`, device: PTY_MAJOR }
    has(f, program, FIRST_SIDE, want)
    f.equal("nobody may use it", program.chmod(FIRST_SIDE, 0), 0)
    has(f, program, FIRST_SIDE, { ...want, mode: 0 })
    isGood(f, h, ...CHANGES)
  },
  "a terminal that the page opens is free for the session of a program"(f) {
    const [h, program] = scene()
    const { kernel } = h.world
    f.equal("its number", makeTerminal(kernel), 0)
    const page = pageBeside(h.world)
    const slot = pageProcess(page)
    const files = new PageFilesInRust(coreOf(page), slot)
    const isFree = (when: string): void => {
      f.equal(`its session ${when}`, terminalWord(kernel, 0, TerminalRow.Session), 0)
      f.equal(`the page's terminal ${when}`, kernel.proc(slot, P.Terminal), 0)
    }
    const beside = { acts: ActsAs.Itself, from: ROOT_INO }
    for (const flags of [OpenFlag.READ, OpenFlag.READ | OpenFlag.WRITE]) {
      // It is no file of the store, so it has no handle there.
      f.equal("the page opens its name", files.open(FIRST_SIDE, flags, 0, beside), 0)
      isFree("after that")
      files.close(0)
    }
    const side = openSide(page.kernel, slot, 0)
    f.isTrue(`the page opens it without a name: ${side}`, side >= 0)
    isFree("after that too")
    opens(f, program, FIRST_SIDE)
    const session = terminalWord(kernel, 0, TerminalRow.Session)
    f.equal("the session that has it", session, program.by!.pid)
    opens(f, program, OWN)
    isGood(f, h, "path_open_mode")
  },
  "the console is the terminal with which a system begins, and nothing after that is closed"(f) {
    const [h, program] = scene()
    const { kernel } = h.world
    const { slot } = program.by!
    const usual = { mode: FOR_ALL, owner: "0:0", device: CONSOLE }
    has(f, program, CONSOLE_NAME, usual)
    f.equal("open it before there is one", program.open(CONSOLE_NAME, Rights.BOTH), ENXIO)
    const side = makeForPage(kernel, slot)
    f.isTrue(`the page's terminal: ${side}`, side >= 0)
    has(f, program, CONSOLE_NAME, usual)
    h.world.programs.beFirst(slot)
    const console = opens(f, program, CONSOLE_NAME)
    has(f, program, CONSOLE_NAME, { mode: ITS_OWN, owner: `0:${TTY}`, device: CONSOLE })
    const file = agree(f, program, CONSOLE_NAME, console)
    f.isTrue("its other name is another file", agree(f, program, FIRST_SIDE, side) !== file)
    becomes(program, USER)
    f.equal("somebody else reads it", program.access(CONSOLE_NAME, May.READ), Errno.ACCES)
    f.equal("somebody else opens it", program.open(CONSOLE_NAME, Rights.BOTH), Errno.ACCES)
    f.equal("somebody else changes it", program.chmod(CONSOLE_NAME, FOR_ALL), Errno.PERM)
    becomes(program, 0)
    f.equal("change its mode", program.chmod(CONSOLE_NAME, READABLE), 0)
    has(f, program, FIRST_SIDE, { mode: READABLE, owner: `0:${TTY}`, device: PTY_MAJOR })
    f.equal("change it back", program.fchmod(console, ITS_OWN), 0)
    has(f, program, CONSOLE_NAME, { mode: ITS_OWN, owner: `0:${TTY}`, device: CONSOLE })
    f.equal("print there", program.writeText(console, "hello"), 0)
    takeRest(kernel, slot, 0, OUT_RING)
    has(f, program, CONSOLE_NAME, usual)
    f.equal("open it after it was closed", program.open(CONSOLE_NAME, Rights.BOTH), ENXIO)
    f.equal("the link", program.readlink(`/proc/self/fd/${console}`), CONSOLE_NAME)
    isGood(f, h, "path_open_mode")
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
