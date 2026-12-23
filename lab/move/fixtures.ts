/** The C test programs that main already has, and what each must print. Nothing here is new: the sources stay where they are. */
import { readdirSync } from "node:fs"
import { LIBC_TEST } from "./places.ts"

export enum Group {
  /** `tests/fixtures/*.c` with an `.expected` file that Linux prints too. */
  Linux = "linux",
  /** The same, with threads. */
  LinuxThreads = "linux-threads",
  /** `test/src/*.c` of our wasi-libc: exit status 0. */
  Libc = "libc",
  /** Open POSIX Test Suite: exit status 0. */
  Posix = "posix",
  PosixThreads = "posix-threads",
  /** Our own, for the tests beside this file. */
  Own = "own",
}
export interface Fixture {
  readonly name: string
  readonly group: Group
  readonly source: string
  readonly support: readonly string[]
  readonly threads: boolean
  readonly flags: readonly string[]
  /** Waffle's object files of the C library that it links. */
  readonly objects: readonly string[]
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** The file with the output of Linux. */
  readonly expected?: string
  readonly match?: string
}

export const WAFFLE = `${import.meta.dir}/../../packages/waffle`
export const WASI_LIBC = process.env.LAB_WASI_LIBC ?? "/work/projects/wasi-libc"
const PROCESS = "waffle-process.o"
const SOCKETS = "waffle-sockets.o"
const LOCKS = "waffle-locks.o"
const FORK = "waffle-continuation-fork.o"
/** Programs that call `setjmp`. */
const JUMPS = ["-mllvm", "-wasm-enable-sjlj", "-mllvm", "-wasm-use-legacy-eh=false"]
const FORKING = ["-D_WAFFLE_CONTINUATION_FORK", "-D_WASI_EMULATED_SIGNAL"]
const plain = { support: [] as string[], threads: false, flags: [] as string[], objects: [PROCESS, SOCKETS, LOCKS], argv: [] as string[], env: {} }

const COMPARED = [
  "libc-posix-wiring", "libc-proc", "libc-pipe-fstat", "libc-fifo-reopen", "libc-descriptor-io", "libc-pipe-writable", "libc-pipe-handoff",
  "libc-socket-poll", "libc-socket-unconnected", "libc-socket-refused-connect", "libc-poll-fd-state", "libc-memfd-seals", "libc-linux-events",
  "libc-opath-parity", "libc-statfs-parity", "libc-signals-parity", "libc-clock-parity", "libc-resource-limits", "libc-ppoll", "libc-sched-parity",
  "libc-process", "libc-posix-spawn-exec", "s2a-sigchld-waitid", "s3-timers-sleep", "sigtimedwait-guest", "libc-device",
]
/** They used the first kind of fork, which the new kernel does not have. Here they get the one that it has. */
const FORKED = [
  "libc-fork-proc", "libc-fork-self", "libc-fork-limits", "libc-fork-start-command", "s2b-sigpipe", "libc-pty-parity",
  "procfs-comm", "procfs-fd-stat", "procfs-held-stat",
]
/** The lab's C library has no `getdents64` yet. */
const LISTING = ["-include", `${import.meta.dir}/../late/programs/getdents.h`]
const THREADED = [
  "libc-proc-threads", "thread-signal-mask", "thread-kill-signals", "close-visibility", "pipe-reads", "pipe-short-reads", "pipe-unread-bytes",
  "libc-ppoll-threads", "tty-edge-events",
]

/** Tests of wasi-libc that need something else: a component, threads, a network outside or a folder of the host. */
const NOT_OURS = /^(coop_|sockets-|udp|tcp|poll-connect|poll-nonblocking|setsockopt|getaddrinfo|initial_cwd_|external_entrypoint|multi_tls|task_|futex_|busywait|pthread_(cond|mutex|tsd|timedwait)|cwd_relative_threads|test-|link_|stdio-dup2-fflush|strcspn|strspn)/
const LIBC_MORE: Readonly<Record<string, Partial<Fixture>>> = {
  argv_two_args: { argv: ["foo", "bar"] },
  initial_cwd: { argv: ["/"] },
  opendir: { argv: ["/tmp"] },
  open_relative_path: { argv: ["/tmp"] },
  "environ-reset": { env: { WASI_ENV_TEST: "original", WASI_ENV_EMPTY: "" } },
  external_env: { env: { VAR1: "foo", VAR2: "bar" } },
  "mmap-pread-fail": { flags: ["-D_WASI_EMULATED_MMAN", "-lwasi-emulated-mman"] },
  time_and_times: { flags: ["-D_WASI_EMULATED_PROCESS_CLOCKS", "-lwasi-emulated-process-clocks"] },
  setjmp: { flags: JUMPS.concat("-lsetjmp") },
  hello: { match: "Hello, World!" },
  "stdio-dup-shared-buffer": { match: "abcd\n" },
  "stdio-dup-close": { match: "hello" },
  "stdio-dup-exit": { match: "before-exit" },
  "stdio-dup-abort": { match: "before-abort" },
}
/** Open POSIX programs without threads, as `tests/pthread-conformance/build.ts` has them. */
const SINGLE = /^posix-sem-(?!unlink-[79]-1)/

const SUPPORT = ["path", "print", "rand", "utf8"].map((name) => `${LIBC_TEST}/src/common/${name}.c`)
const named = (names: readonly string[], more: Partial<Fixture>): Fixture[] =>
  names.map((name) => ({ ...plain, name, group: Group.Linux, source: `${WAFFLE}/tests/fixtures/${name}.c`, expected: `${WAFFLE}/tests/fixtures/${name}.expected`, ...more }))

export function fixtures(): Fixture[] {
  const libc = readdirSync(`${WASI_LIBC}/test/src`)
    .filter((file) => file.endsWith(".c") && !NOT_OURS.test(file))
    .map((file) => file.slice(0, -2))
    .map((name) => ({ ...plain, name: `libc-test-${name}`, group: Group.Libc, source: `${WASI_LIBC}/test/src/${name}.c`, support: SUPPORT, ...LIBC_MORE[name] }))
  const suite = `${WAFFLE}/tests/pthread-conformance/vendor/open-posix`
  const posix = readdirSync(suite)
    .filter((file) => /^posix-.*\.c$/.test(file))
    .map((file) => file.slice(0, -2))
    .map((name) => {
      const threads = !SINGLE.test(name)
      return { ...plain, name, group: threads ? Group.PosixThreads : Group.Posix, source: `${suite}/${name}.c`, threads, flags: ["-std=gnu99", "-w", "-DVERBOSE=0"] }
    })
  return named(COMPARED, { flags: ["-ffunction-sections", "-Wl,--gc-sections"] }).concat(
    named(["libc-sjlj", "s1b-signal-dispatch"], { flags: JUMPS.concat("-lsetjmp") }),
    named(["libc-fork-s2q"], { flags: FORKING.concat(JUMPS, "-lsetjmp", "-lwasi-emulated-signal"), objects: plain.objects.concat(FORK) }),
    named(["libc-popen"], {}),
    named(FORKED, { flags: FORKING.concat("-lwasi-emulated-signal"), objects: plain.objects.concat(FORK) }),
    named(["procfs-links"], { flags: FORKING.concat(LISTING, "-lwasi-emulated-signal"), objects: plain.objects.concat(FORK) }),
    named(THREADED, { group: Group.LinuxThreads, threads: true }),
    named(["libc-mmap-shared"], { group: Group.LinuxThreads, threads: true, flags: ["-lwasi-emulated-mman"] }),
    { ...plain, name: "long-wait", group: Group.Own, source: `${import.meta.dir}/../../packages/waffle/tests/kernel/guests/move/long-wait.c` },
    libc,
    posix,
  )
}
