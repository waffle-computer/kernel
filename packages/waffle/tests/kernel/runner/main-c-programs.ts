/**
 * The C test programs that are older than this runner, and what each must print. They stay where they are: in
 * `tests/fixtures`, in the Open POSIX Test Suite, and among the tests of our C library.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readWasiLibcPin } from "../../../../../tools/wasi-libc-install.ts"
import { type Guest, isThreaded } from "./guests.ts"
import { fetchedArchive, PACKAGE, type Remote } from "./places.ts"

export interface MainProgram {
  /** `linux/NAME`, `libc/NAME` or `posix/NAME`. */
  readonly name: string
  readonly guest: Guest
  readonly needsThreads: boolean
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string | undefined
  readonly asRoot?: boolean | undefined
  /** The file with the output of Linux. Without one the status must be 0. */
  readonly expected?: string
  /** What must be somewhere in its output. */
  readonly match?: string | undefined
  /** It ends itself with this. */
  readonly status: number
}
const Group = { Linux: "linux", Libc: "libc", Posix: "posix" } as const
type Group = (typeof Group)[keyof typeof Group]

const FIXTURES = join(PACKAGE, "tests/fixtures")
const POSIX = join(PACKAGE, "tests/pthread-conformance/vendor/open-posix")
const wordsOf = (text: string): string[] => text.trim().split(/\s+/)
/** Each has a file `NAME.expected` beside it. `procfs-links.c` is not here: our C library has no `getdents64`. */
const COMPARED = wordsOf(`
  libc-posix-wiring libc-proc libc-pipe-fstat libc-fifo-reopen libc-descriptor-io libc-pipe-writable
  libc-pipe-handoff libc-socket-poll libc-socket-unconnected libc-socket-refused-connect
  libc-poll-fd-state libc-memfd-seals libc-linux-events libc-opath-parity libc-statfs-parity
  libc-signals-parity libc-clock-parity libc-resource-limits libc-ppoll libc-sched-parity libc-process
  libc-posix-spawn-exec s2a-sigchld-waitid s3-timers-sleep sigtimedwait-guest libc-device libc-sjlj
  s1b-signal-dispatch libc-fork-s2q libc-popen libc-fork-proc libc-fork-self libc-fork-limits
  libc-fork-start-command s2b-sigpipe libc-pty-parity procfs-comm procfs-fd-stat procfs-held-stat`)
const THREADED = wordsOf(`
  libc-proc-threads thread-signal-mask thread-kill-signals close-visibility pipe-reads pipe-short-reads
  pipe-unread-bytes libc-ppoll-threads tty-edge-events libc-mmap-shared`)

/** Tests of the C library that need something else: a component, a network outside or a folder of the computer. */
const NOT_OURS =
  /^(coop_|sockets-|udp|tcp|poll-connect|poll-nonblocking|setsockopt|getaddrinfo|initial_cwd_|external_entrypoint|multi_tls|task_|futex_|busywait|pthread_(cond|mutex|tsd|timedwait)|cwd_relative_threads|test-|link_|stdio-dup2-fflush|strcspn|strspn)/
/** The version of `libc-test` that the tests of our C library were written for. The library's own build names it too. */
const LIBC_TEST_COMMIT = "18e28496adee3d84fefdda6efcb9c5b8996a2398"
const LIBC_TEST: Remote = {
  url: `https://github.com/bytecodealliance/libc-test/archive/${LIBC_TEST_COMMIT}.tar.gz`,
  sha256: "5838fed9a3a46c845359e5bc18173624e431ce46eee6c645e49948c8578bc099",
}
const ABORTED = 134
type More = Partial<Pick<MainProgram, "argv" | "env" | "cwd" | "asRoot" | "match" | "status">>
const LIBC_MORE: Readonly<Record<string, More>> = {
  argv_two_args: { argv: ["foo", "bar"] },
  initial_cwd: { argv: ["/"], cwd: "/", asRoot: true },
  close: { asRoot: true },
  link: { cwd: "/", asRoot: true },
  ftruncate: { asRoot: true },
  opendir: { argv: ["/tmp"] },
  open_relative_path: { argv: ["/tmp"] },
  "environ-reset": { env: { WASI_ENV_TEST: "original", WASI_ENV_EMPTY: "" } },
  external_env: { env: { VAR1: "foo", VAR2: "bar" } },
  hello: { match: "Hello, World!" },
  "stdio-dup-shared-buffer": { match: "abcd\n" },
  "stdio-dup-close": { match: "hello" },
  "stdio-dup-exit": { match: "before-exit" },
  "stdio-dup-abort": { match: "before-abort", status: ABORTED },
}
/**
 * These tests use the last two Wasm pages as scratch. Reserve them after the stack and static
 * data because this runner uses a larger stack than the library's test/CMakeLists.txt.
 */
const MEMORY_END = new Set(["memchr", "memcmp", "strchrnul", "stpcpy", "strlen", "strrchr"])
const SCRATCH_PAGES = "-Wl,--initial-heap=131072"
/** Programs of the Open POSIX Test Suite without threads. */
const SINGLE = /^posix-sem-(?!unlink-[79]-1)/

function program(
  group: Group,
  guest: Guest,
  more: More & { name?: string; expected?: string } = {},
): MainProgram {
  return {
    name: `${group}/${guest.name}`,
    guest,
    needsThreads: guest.isThreaded ?? false,
    argv: [],
    env: {},
    status: 0,
    ...more,
  }
}
function ofLinux(name: string, isThreaded: boolean): MainProgram {
  const source = join(FIXTURES, `${name}.c`)
  const expected = join(FIXTURES, `${name}.expected`)
  return program(Group.Linux, { name, source, isThreaded }, { expected })
}
const cNames = (folder: string): string[] =>
  readdirSync(folder)
    .filter((file) => file.endsWith(".c"))
    .map((file) => file.slice(0, -2))
    .toSorted()

async function ofLibc(): Promise<MainProgram[]> {
  const { sourceUrl, sourceSha256 } = readWasiLibcPin(PACKAGE)
  const library = await fetchedArchive({ url: sourceUrl, sha256: sourceSha256 })
  const tests = join(library, "test/src")
  const recipe = await Bun.file(join(library, "test/CMakeLists.txt")).text()
  const wanted = /set\(LIBC_TEST_COMMIT (\w+)\)/.exec(recipe)?.[1]
  if (wanted !== LIBC_TEST_COMMIT)
    throw new Error(
      `the C library wants libc-test ${wanted}, and this runner has ${LIBC_TEST_COMMIT}`,
    )
  const common = join(await fetchedArchive(LIBC_TEST), "src/common")
  const support = ["path", "print", "rand", "utf8"].map((name) => join(common, `${name}.c`))
  return cNames(tests)
    .filter((name) => !NOT_OURS.test(name))
    .map((name) => {
      const source = join(tests, `${name}.c`)
      const flags = [`-I${common}`]
      if (MEMORY_END.has(name)) flags.push(SCRATCH_PAGES)
      const guest = {
        // One of them is `sleep.c`, and there is a released `sleep`.
        name: `${Group.Libc}.${name}`,
        source,
        support,
        flags,
        isThreaded: isThreaded(readFileSync(source, "utf8")),
      }
      return program(Group.Libc, guest, { name: `${Group.Libc}/${name}`, ...LIBC_MORE[name] })
    })
}
function ofPosix(name: string): MainProgram {
  const flags = ["-std=gnu99", "-w", "-DVERBOSE=0"]
  const source = join(POSIX, `${name}.c`)
  return program(Group.Posix, { name, source, flags, isThreaded: !SINGLE.test(name) })
}

export async function mainPrograms(): Promise<MainProgram[]> {
  const compared = COMPARED.map((name) => ofLinux(name, false))
  const threaded = THREADED.map((name) => ofLinux(name, true))
  const posix = cNames(POSIX)
    .filter((name) => name.startsWith("posix-"))
    .map(ofPosix)
  return compared.concat(threaded, await ofLibc(), posix)
}
