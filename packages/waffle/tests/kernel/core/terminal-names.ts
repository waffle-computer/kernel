/**
 * The names of terminals and what was opened by them, as Linux has it: they tell the same file, its rights are those of the terminal,
 * and a side has a name only while somebody has its master.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/terminal-names.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FT_CHAR, Open } from "../../../kernel/abi/wire.ts"
import { ENXIO } from "../../../kernel/core-ts/abi/wire.ts"
import { May } from "../../../kernel/core-ts/files/src/shared/lookup.ts"
import { Ioctl, PtyFlag } from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { devices } from "../../../kernel/late/system-image.ts"
import { Device, Errno, P, PTMX, PTY_MAJOR } from "../core.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, runCases } from "./findings.ts"
import { makeForPage } from "./page-terminals.ts"
import { Program } from "./program.ts"
import { Rights } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { terminalsOf } from "./with-terminals.ts"

const [OWN, NEW, FOLDER] = ["/dev/tty", "/dev/ptmx", "/dev/pts"] as const
const [FIRST_SIDE, SECOND_SIDE, INNER] = [`${FOLDER}/0`, `${FOLDER}/1`, `${FOLDER}/ptmx`] as const
const CONSOLE_NAME = "/dev/console"
/** The group of all terminals, and a user of programs who is in none of the groups here. */
const [TTY, USER] = [5, 1000] as const
const [FOR_ALL, ITS_OWN] = [0o666, 0o620] as const
const [READ_WRITE, ANY] = [May.READ | May.WRITE, 0] as const
const CALLS = ["path_filestat_ext", "fd_filestat_ext", "path_access", "path_readlink"] as const

/** A program in a session of its own, with the names that a system has in `/dev`. */
function scene(f: Findings): readonly [h: Hand, program: Program] {
  const h = new Hand(false)
  const { files, kernel } = h.world
  h.addProc()
  for (const [what, make] of devices(files)) f.equal(`make ${what}`, make(), 0)
  f.equal(`make ${CONSOLE_NAME}`, files.device(CONSOLE_NAME, CONSOLE), 0)
  const program = new Program(h)
  program.by = childOf(h, h.task, WORKER)
  kernel.setsid(program.by.slot)
  return [h, program]
}
function isGood(f: Findings, h: Hand, ...others: readonly string[]): void {
  f.isWhole(h)
  isInRust(f, h, ...CALLS, ...others)
}
/** From now on the program belongs to this user and group. */
function becomes({ h, by }: Program, uid: number, gid = uid): void {
  h.world.kernel.setProc(by!.slot, P.Uid, uid)
  h.world.kernel.setProc(by!.slot, P.Gid, gid)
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
    const [h, program] = scene(f)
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
    const [h, program] = scene(f)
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
    const [h, program] = scene(f)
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
    const [h, program] = scene(f)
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
  "the console is the terminal with which a system begins, and nothing after that is closed"(f) {
    const [h, program] = scene(f)
    const { kernel } = h.world
    const { slot } = program.by!
    const usual = { mode: FOR_ALL, owner: "0:0", device: CONSOLE }
    has(f, program, CONSOLE_NAME, usual)
    f.equal("open it before there is one", program.open(CONSOLE_NAME, Rights.BOTH), ENXIO)
    const side = makeForPage(kernel, slot)
    f.isTrue(`the page's terminal: ${side}`, side >= 0)
    has(f, program, CONSOLE_NAME, usual)
    kernel.beFirst(slot)
    const console = opens(f, program, CONSOLE_NAME)
    has(f, program, CONSOLE_NAME, { mode: ITS_OWN, owner: `0:${TTY}`, device: CONSOLE })
    const file = agree(f, program, CONSOLE_NAME, console)
    f.isTrue("its other name is another file", agree(f, program, FIRST_SIDE, side) !== file)
    becomes(program, USER)
    f.equal("somebody else reads it", program.access(CONSOLE_NAME, May.READ), Errno.ACCES)
    f.equal("somebody else opens it", program.open(CONSOLE_NAME, Rights.BOTH), Errno.ACCES)
    becomes(program, 0)
    f.equal("print there", program.writeText(console, "hello"), 0)
    kernel.update(() => terminalsOf(kernel).hangUp(0))
    has(f, program, CONSOLE_NAME, usual)
    f.equal("open it after it was closed", program.open(CONSOLE_NAME, Rights.BOTH), ENXIO)
    f.equal("the link", program.readlink(`/proc/self/fd/${console}`), CONSOLE_NAME)
    isGood(f, h, "path_open_mode")
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
