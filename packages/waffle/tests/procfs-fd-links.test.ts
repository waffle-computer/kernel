import { expect, test } from "bun:test"
import { ENOTCAPABLE } from "../core/control/errno.js"
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { FT_CHAR, FT_DIR, FT_FILE, FT_SYMLINK } from "../core/wasi/preview1-flags.js"
import { createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  buildFdLinksProbe,
  decodeProbe,
  probeStat,
  type ProbeRecord,
  type ProbeStep,
  type Reg,
} from "./fixtures/fd-links-probe.js"

const decoder = new TextDecoder()
const O_CREAT = 1
const O_DIRECTORY = 2
const R_OK = 4
const W_OK = 2
const F_OK = 0
const FILE_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET
const PROGRAM = "/usr/bin/fd-links-probe"
/** `path_open_cooperative`'s result tag for a confirmed alias. */
const COOP_ALIAS = 1

/** Registers the probe steps fill, by name. */
const R = {
  pid: 0,
  pipeRead: 1,
  pipeWrite: 2,
  socketA: 3,
  socketB: 4,
  master: 5,
  slave: 6,
  ctty: 7,
  ptmx: 8,
  eventfd: 9,
  timerfd: 10,
  signalfd: 11,
  epoll: 12,
  memfd: 13,
  devNull: 14,
  devZero: 15,
  directory: 16,
  file: 17,
  gone: 18,
  viaDevFd: 19,
  viaLink: 20,
  hosts: 21,
} as const satisfies Record<string, Reg>

/** Runs `steps` in a fresh runtime and returns each step's record by its label. */
async function runProbe(
  steps: readonly (readonly [string, ProbeStep])[],
): Promise<Map<string, ProbeRecord>> {
  const runtime = createRuntime()
  try {
    const wasm = await buildFdLinksProbe(steps.map(([, step]) => step))
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "fd-links-probe",
        programs: [{ path: PROGRAM, source: async () => wasm }],
      }),
    ])
    const result = await runtime.run(PROGRAM, [], {
      deadlineMs: 30_000,
      stdout: { limitBytes: 1024 * 1024 },
    })
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
    const records = decodeProbe(result.stdout.bytes)
    expect(records).toHaveLength(steps.length)
    return new Map(steps.map(([label], index) => [label, records[index]!]))
  } finally {
    await runtime.dispose()
  }
}

function ok(records: Map<string, ProbeRecord>, label: string): Uint8Array {
  const record = records.get(label)
  if (!record) throw new Error(`no record ${label}`)
  if (record.errno !== 0) throw new Error(`${label} failed with errno ${record.errno}`)
  return record.payload
}

function errnoOf(records: Map<string, ProbeRecord>, label: string): number {
  return records.get(label)!.errno
}

function text(records: Map<string, ProbeRecord>, label: string): string {
  return decoder.decode(ok(records, label))
}

function stat(records: Map<string, ProbeRecord>, label: string) {
  return probeStat(ok(records, label))
}

function identity(records: Map<string, ProbeRecord>, label: string) {
  const { dev, ino } = stat(records, label)
  return { dev, ino }
}

const fdLink = (reg: Reg) => ["proc/self/fd/", { reg }] as const

/** Every descriptor kind, with its link text, fstat and the stat of the text it names. */
function descriptorSteps(): (readonly [string, ProbeStep])[] {
  const kinds: [string, Reg][] = [
    ["pipeRead", R.pipeRead],
    ["pipeWrite", R.pipeWrite],
    ["socketA", R.socketA],
    ["socketB", R.socketB],
    ["master", R.master],
    ["slave", R.slave],
    ["ctty", R.ctty],
    ["ptmx", R.ptmx],
    ["eventfd", R.eventfd],
    ["timerfd", R.timerfd],
    ["signalfd", R.signalfd],
    ["epoll", R.epoll],
    ["memfd", R.memfd],
    ["devNull", R.devNull],
    ["devZero", R.devZero],
    ["directory", R.directory],
    ["file", R.file],
    ["gone", R.gone],
  ]
  const setup: (readonly [string, ProbeStep])[] = [
    ["getpid", { op: "getpid", out: R.pid }],
    ["pipe", { op: "pipe", read: R.pipeRead, write: R.pipeWrite }],
    ["socketpair", { op: "socketpair", a: R.socketA, b: R.socketB }],
    ["setsid", { op: "setsid" }],
    ["openpt", { op: "openpt", out: R.master }],
    ["openPeer", { op: "openPeer", master: R.master, out: R.slave }],
    ["openCtty", { op: "open", path: "dev/tty", out: R.ctty, rights: FILE_RIGHTS }],
    ["openPtmx", { op: "open", path: "dev/ptmx", out: R.ptmx, rights: FILE_RIGHTS }],
    ["eventfd", { op: "eventfd", out: R.eventfd }],
    ["timerfd", { op: "timerfd", out: R.timerfd }],
    ["signalfd", { op: "signalfd", out: R.signalfd }],
    ["epoll", { op: "epoll", out: R.epoll }],
    ["memfd", { op: "memfd", name: "probe", out: R.memfd }],
    ["openNull", { op: "open", path: "dev/null", out: R.devNull, rights: FILE_RIGHTS }],
    ["openZero", { op: "open", path: "dev/zero", out: R.devZero, rights: FILE_RIGHTS }],
    ["openHosts", { op: "open", path: "etc/hosts", out: R.hosts, rights: RIGHT_FD_READ }],
    ["mkdir", { op: "mkdir", path: "tmp/fd-links" }],
    [
      "openDirectory",
      {
        op: "open",
        path: "tmp/fd-links",
        out: R.directory,
        rights: RIGHT_FD_FILESTAT_GET,
        oflags: O_DIRECTORY,
      },
    ],
    [
      "openFile",
      {
        op: "open",
        path: "tmp/fd-links/file.txt",
        out: R.file,
        rights: FILE_RIGHTS,
        oflags: O_CREAT,
      },
    ],
    [
      "openGone",
      {
        op: "open",
        path: "tmp/fd-links/gone.txt",
        out: R.gone,
        rights: FILE_RIGHTS,
        oflags: O_CREAT,
      },
    ],
    ["unlinkGone", { op: "unlink", path: "tmp/fd-links/gone.txt" }],
  ]
  const probes = kinds.flatMap(([name, reg]): (readonly [string, ProbeStep])[] => [
    [`${name}.link`, { op: "readlink", path: fdLink(reg) }],
    [`${name}.fstat`, { op: "fstat", fd: reg }],
    [`${name}.statLink`, { op: "statLink", path: fdLink(reg) }],
  ])
  const pidLinks: (readonly [string, ProbeStep])[] = [
    ["cwd.before", { op: "readlink", path: "proc/self/cwd" }],
    ["root", { op: "readlink", path: "proc/self/root" }],
    ["pidRoot", { op: "readlink", path: ["proc/", { reg: R.pid }, "/root"] }],
    ["chdir", { op: "chdir", path: "tmp/fd-links" }],
    ["cwd.after", { op: "readlink", path: ["proc/", { reg: R.pid }, "/cwd"] }],
    ["cwd.lstat", { op: "stat", path: "proc/self/cwd", nofollow: true }],
    ["hosts.link", { op: "readlink", path: fdLink(R.hosts) }],
    ["stdout.link", { op: "readlink", path: "proc/self/fd/1" }],
  ]
  return setup.concat(probes, pidLinks)
}

test("/proc/<pid>/fd link text names every descriptor kind as Linux does", async () => {
  const records = await runProbe(descriptorSteps())

  // A pipe's two ends share one non-zero inode, which `fstat` and the link text agree on.
  const pipeIno = stat(records, "pipeRead.fstat").ino
  expect(pipeIno).toBeGreaterThan(0n)
  expect(stat(records, "pipeWrite.fstat").ino).toBe(pipeIno)
  expect(text(records, "pipeRead.link")).toBe(`pipe:[${pipeIno}]`)
  expect(text(records, "pipeWrite.link")).toBe(`pipe:[${pipeIno}]`)

  // Each socket has its own non-zero inode.
  const socketA = stat(records, "socketA.fstat").ino
  const socketB = stat(records, "socketB.fstat").ino
  expect(socketA).toBeGreaterThan(0n)
  expect(socketB).toBeGreaterThan(0n)
  expect(socketA).not.toBe(socketB)
  expect(text(records, "socketA.link")).toBe(`socket:[${socketA}]`)
  expect(text(records, "socketB.link")).toBe(`socket:[${socketB}]`)

  // Terminals: every master is /dev/ptmx, the slave its /dev/pts entry, the ctty /dev/tty. The
  // stat of each text is the descriptor's own device and inode, which musl's ttyname_r checks.
  expect(text(records, "master.link")).toBe("/dev/ptmx")
  expect(text(records, "ptmx.link")).toBe("/dev/ptmx")
  expect(text(records, "slave.link")).toMatch(/^\/dev\/pts\/\d+$/)
  expect(text(records, "ctty.link")).toBe("/dev/tty")
  for (const name of ["master", "ptmx", "slave", "ctty"]) {
    expect(identity(records, `${name}.statLink`)).toEqual(identity(records, `${name}.fstat`))
    expect(stat(records, `${name}.fstat`).filetype).toBe(FT_CHAR)
  }

  expect(text(records, "eventfd.link")).toBe("anon_inode:[eventfd]")
  expect(text(records, "timerfd.link")).toBe("anon_inode:[timerfd]")
  expect(text(records, "signalfd.link")).toBe("anon_inode:[signalfd]")
  expect(text(records, "epoll.link")).toBe("anon_inode:[eventpoll]")
  expect(text(records, "memfd.link")).toBe("/memfd:probe (deleted)")

  // Devices by their devfs name, directories and files by path.
  const named = [
    ["devNull", "/dev/null"],
    ["devZero", "/dev/zero"],
    ["directory", "/tmp/fd-links"],
    ["file", "/tmp/fd-links/file.txt"],
  ] as const
  for (const [name, path] of named) {
    expect(text(records, `${name}.link`)).toBe(path)
    expect(identity(records, `${name}.statLink`)).toEqual(identity(records, `${name}.fstat`))
  }
  expect(stat(records, "directory.fstat").filetype).toBe(FT_DIR)
  expect(stat(records, "file.fstat").filetype).toBe(FT_FILE)
  expect(text(records, "gone.link")).toBe(" (deleted)")
  // A synthetic /etc file by its path; a stream the host serves has no inode to name.
  expect(text(records, "hosts.link")).toBe("/etc/hosts")
  expect(text(records, "stdout.link")).toBe("anon_inode:[host-stream]")

  expect(text(records, "cwd.before")).toBe("/")
  expect(text(records, "root")).toBe("/")
  expect(text(records, "pidRoot")).toBe("/")
  expect(text(records, "cwd.after")).toBe("/tmp/fd-links")
  expect(stat(records, "cwd.lstat").filetype).toBe(FT_SYMLINK)
}, 60_000)

/** `/dev/fd` and the stdio names, spelled directly and through user symlinks. */
function descriptorNameSteps(): (readonly [string, ProbeStep])[] {
  const viaDevFd = ["dev/fd/", { reg: R.file }] as const
  return [
    ["mkdir", { op: "mkdir", path: "tmp/names" }],
    [
      "openFile",
      { op: "open", path: "tmp/names/file.txt", out: R.file, rights: FILE_RIGHTS, oflags: O_CREAT },
    ],
    ["fstat.file", { op: "fstat", fd: R.file }],
    ["fstat.stdout", { op: "fstat", fd: 1 }],
    ["linkStdout", { op: "symlink", target: "/dev/stdout", link: "tmp/names/out" }],
    ["linkFd", { op: "symlink", target: ["/dev/fd/", { reg: R.file }], link: "tmp/names/fd" }],

    ["stat.devFd", { op: "stat", path: "dev/fd" }],
    ["lstat.devFd", { op: "stat", path: "dev/fd", nofollow: true }],
    ["readlink.devFd", { op: "readlink", path: "dev/fd" }],
    ["access.devFd", { op: "access", path: "dev/fd", mode: R_OK }],
    [
      "open.devFd",
      {
        op: "open",
        path: "dev/fd",
        out: R.viaDevFd,
        rights: RIGHT_FD_FILESTAT_GET,
        oflags: O_DIRECTORY,
      },
    ],

    ["stat.devFdN", { op: "stat", path: viaDevFd }],
    ["lstat.devFdN", { op: "stat", path: viaDevFd, nofollow: true }],
    ["readlink.devFdN", { op: "readlink", path: viaDevFd }],
    ["access.devFdN", { op: "access", path: viaDevFd, mode: R_OK | W_OK }],
    ["open.devFdN", { op: "open", path: viaDevFd, out: R.viaLink, rights: FILE_RIGHTS }],
    ["fstat.devFdN", { op: "fstat", fd: R.viaLink }],
    ["close.devFdN", { op: "close", fd: R.viaLink }],

    ["stat.procFdN", { op: "stat", path: fdLink(R.file) }],
    ["lstat.procFdN", { op: "stat", path: fdLink(R.file), nofollow: true }],
    ["readlink.procFdN", { op: "readlink", path: fdLink(R.file) }],
    ["access.procFdN", { op: "access", path: fdLink(R.file), mode: R_OK }],

    ["stat.stdin", { op: "stat", path: "dev/stdin" }],
    ["stat.stdout", { op: "stat", path: "dev/stdout" }],
    ["stat.stderr", { op: "stat", path: "dev/stderr" }],
    ["lstat.stdout", { op: "stat", path: "dev/stdout", nofollow: true }],
    ["readlink.stdin", { op: "readlink", path: "dev/stdin" }],
    ["readlink.stdout", { op: "readlink", path: "dev/stdout" }],
    ["readlink.stderr", { op: "readlink", path: "dev/stderr" }],
    ["access.stdout", { op: "access", path: "dev/stdout", mode: W_OK }],
    ["access.null", { op: "access", path: "dev/null", mode: R_OK | W_OK }],

    ["stat.linkStdout", { op: "stat", path: "tmp/names/out" }],
    ["access.linkStdout", { op: "access", path: "tmp/names/out", mode: F_OK }],
    ["stat.linkFd", { op: "stat", path: "tmp/names/fd" }],
    ["access.linkFd", { op: "access", path: "tmp/names/fd", mode: R_OK }],
    ["open.linkFd", { op: "open", path: "tmp/names/fd", out: R.viaLink, rights: FILE_RIGHTS }],
    ["fstat.linkFd", { op: "fstat", fd: R.viaLink }],

    ["coop.devFdN", { op: "coop", path: viaDevFd, rights: FILE_RIGHTS, expected: { reg: R.file } }],
    [
      "coop.devDotFdN",
      {
        op: "coop",
        path: ["dev//./fd/", { reg: R.file }],
        rights: FILE_RIGHTS,
        expected: { reg: R.file },
      },
    ],
    ["coop.stdin", { op: "coop", path: "dev/stdin", rights: RIGHT_FD_READ, expected: 0 }],
    [
      "coop.linkFd",
      { op: "coop", path: "tmp/names/fd", rights: FILE_RIGHTS, expected: { reg: R.file } },
    ],
  ]
}

test("/dev/fd, /dev/std* and /proc/self/fd/N resolve as descriptor names", async () => {
  const records = await runProbe(descriptorNameSteps())
  const file = identity(records, "fstat.file")
  const stdout = identity(records, "fstat.stdout")

  expect(stat(records, "stat.devFd").filetype).toBe(FT_DIR)
  expect(stat(records, "lstat.devFd").filetype).toBe(FT_SYMLINK)
  expect(text(records, "readlink.devFd")).toBe("/proc/self/fd")
  expect(errnoOf(records, "access.devFd")).toBe(0)
  expect(errnoOf(records, "open.devFd")).toBe(0)

  expect(identity(records, "stat.devFdN")).toEqual(file)
  expect(stat(records, "lstat.devFdN").filetype).toBe(FT_SYMLINK)
  expect(text(records, "readlink.devFdN")).toBe("/tmp/names/file.txt")
  expect(errnoOf(records, "access.devFdN")).toBe(0)
  expect(identity(records, "fstat.devFdN")).toEqual(file)

  expect(identity(records, "stat.procFdN")).toEqual(file)
  expect(stat(records, "lstat.procFdN").filetype).toBe(FT_SYMLINK)
  expect(text(records, "readlink.procFdN")).toBe("/tmp/names/file.txt")
  expect(errnoOf(records, "access.procFdN")).toBe(0)

  expect(identity(records, "stat.stdout")).toEqual(stdout)
  for (const name of ["stdin", "stdout", "stderr"]) expect(errnoOf(records, `stat.${name}`)).toBe(0)
  expect(stat(records, "lstat.stdout").filetype).toBe(FT_SYMLINK)
  expect(text(records, "readlink.stdin")).toBe("/proc/self/fd/0")
  expect(text(records, "readlink.stdout")).toBe("/proc/self/fd/1")
  expect(text(records, "readlink.stderr")).toBe("/proc/self/fd/2")
  expect(errnoOf(records, "access.stdout")).toBe(0)
  expect(errnoOf(records, "access.null")).toBe(0)

  expect(identity(records, "stat.linkStdout")).toEqual(stdout)
  expect(errnoOf(records, "access.linkStdout")).toBe(0)
  expect(identity(records, "stat.linkFd")).toEqual(file)
  expect(errnoOf(records, "access.linkFd")).toBe(0)
  expect(identity(records, "fstat.linkFd")).toEqual(file)

  // `path_open_cooperative` confirms a direct spelling and refuses a symlink to the name.
  const words = (label: string) => {
    const view = new DataView(ok(records, label).buffer)
    return [view.getUint32(0, true), view.getUint32(4, true)]
  }
  const fileFd = new DataView(ok(records, "openFile").buffer).getUint32(0, true)
  expect(words("coop.devFdN")).toEqual([COOP_ALIAS, fileFd])
  expect(words("coop.devDotFdN")).toEqual([COOP_ALIAS, fileFd])
  expect(words("coop.stdin")).toEqual([COOP_ALIAS, 0])
  expect(errnoOf(records, "coop.linkFd")).toBe(ENOTCAPABLE)
}, 60_000)
