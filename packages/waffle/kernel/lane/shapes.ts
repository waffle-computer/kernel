import type { GuestImport } from "../abi/imports.ts"
import { Ioctl, TermiosWord } from "../tables/termios.ts"

/**
 * What each import does with the program's memory, so that the lane can copy just that. A mark for each argument, or for two:
 *
 * - `i` an i32, and `I` an i64.
 * - `*24` a pointer to 24 bytes, or null.
 * - `?4` the same for a number that the lane has to know itself. The kernel gets a place for it also when the program leaves
 *   out the pointer: otherwise nobody here could tell how much the call has moved or written.
 * - `s` a pointer and the length to read there. `s4`: how many values of 4 bytes.
 * - `s48#2` only the pointer. Argument 2 says how many values there are.
 * - `b` the same for what the call writes. It is copied back whole, because the window starts as a copy.
 * - `b@6` the same when the call may write less than there is room for. Argument 6 points to how much that was. The call
 *   may be offered less room than the program has, and nothing is copied when it fails.
 * - `v` a pointer, and a pointer to its length, where the call finds the room and leaves the length that it needed.
 */
const WASI: Readonly<Record<string, string>> = {
  fd_close: "i",
  fd_datasync: "i",
  fd_fdstat_get: "i *24",
  fd_fdstat_set_flags: "i i",
  fd_filestat_get: "i *64",
  fd_filestat_set_size: "i I",
  fd_filestat_set_times: "i I I i",
  fd_prestat_dir_name: "i b",
  fd_prestat_get: "i *8",
  // These five have code of their own at the program's end. What the pieces of a list lead to is not marked.
  fd_pread: "i s8 I *4",
  fd_pwrite: "i s8 I *4",
  fd_read: "i s8 *4",
  fd_write: "i s8 *4",
  poll_oneoff: "s48#2 b32 *4",
  fd_readdir: "i b@4 I *4",
  fd_renumber: "i i",
  fd_seek: "i I i *8",
  fd_sync: "i",
  fd_tell: "i *8",
  path_create_directory: "i s",
  path_filestat_get: "i i s *64",
  path_filestat_set_times: "i i s I I i",
  path_link: "i i s i s",
  path_open: "i i s i I I i *4",
  path_readlink: "i s b@5 *4",
  path_remove_directory: "i s",
  path_rename: "i s i s",
  path_symlink: "s i s",
  path_unlink_file: "i s",
  proc_exit: "i",
  sched_yield: "",
  fd_advise: "i I I i",
  fd_allocate: "i I I",
  clock_res_get: "i *8",
}
const FS: Readonly<Record<string, string>> = {
  chdir: "s",
  cwd_route: "",
  fd_filestat_ext: "i b",
  fd_statfs: "i b",
  getcwd: "b@2 *4",
  nprocessors: "*4",
  path_access: "i s i i",
  path_create_directory_mode: "i s i",
  path_filestat_ext: "i i s b",
  path_filestat_set_mode: "i s i i",
  path_open_mode: "i i s i I I i i *4",
  path_statfs: "i i s b",
  sync: "",
  umask: "i *4",
  uname_release: "b",
  fchdir: "i",
  fd_filestat_set_mode: "i i",
  path_truncate: "i s I",
  fd_add_seals: "i i",
  memfd_create: "s i *4",
  fd_flock: "i i",
  fd_get_seals: "i *4",
  fd_lock: "i i i i I I *24",
  inotify_add_watch: "i s i",
  inotify_init1: "i",
  inotify_rm_watch: "i i",
  path_mkfifo: "i s i",
  sysinfo: "b",
}
const NET: Readonly<Record<string, string>> = {
  accept4: "i v i *4",
  bind: "i s",
  connect: "i s",
  getpeername: "i v",
  getsockname: "i v",
  getsockopt: "i i i v",
  listen: "i i",
  recv: "i b@4 i ?4",
  recvfrom: "i b@6 i v ?4 *4",
  recvmsg: "i b@8 i v b4@10 ?4 ?4 ?4",
  send: "i s i ?4",
  sendmsg: "i s i s s4 ?4",
  sendto: "i s i s ?4",
  setsockopt: "i i i s",
  shutdown: "i i",
  socket: "i i i *4",
  socketpair: "i i i *8",
}
const PROC: Readonly<Record<string, string>> = {
  __waffle_fatal: "",
  children_cpu_time: "*8",
  claim_signal: "*24",
  clock_nanosleep: "i i *16 *16",
  dup: "i",
  exec: "i i",
  fd_cloexec: "i i",
  fd_dup: "i i i",
  getpgid: "i",
  getpid: "",
  kill: "i i",
  kill_group: "i i",
  parent_process_id: "",
  pipe2: "*8 i",
  prlimit: "i i *16 *16",
  probe_process: "i",
  process_id: "",
  release_start_status: "i",
  setpgid: "i i",
  setsid: "",
  signal: "i i",
  signal_mask: "i *8 *8",
  // Like `exec`, it has code of its own at the program's end.
  spawn: "i i",
  sigsuspend: "s",
  start_status: "i",
  thread_id: "",
  thread_id_of: "i",
  thread_kill: "i i",
  // At most so much. The request says what the last one is, see `REQUEST_BYTES`, so it has code of its own at the program's end.
  tty_ioctl: "i i *60",
  waitid: "i i i *32",
  exec_access: "s s",
  inherited_fd: "i",
  interrupted: "",
  itimer_get: "i *32",
  itimer_set: "i *32 *32",
  job_of: "i",
  kill_job: "i i",
  pipe: "*8",
  // The released programs wait for one thing at a time.
  poll: "*16 i i *16",
  signal_pending: "*8",
  wait_job: "i i *8",
  epoll_create1: "i",
  epoll_ctl: "i i i *16",
  epoll_pwait: "i b16@5 I *8 *4",
  eventfd: "i i",
  getsid: "i",
  pidfd_open: "i i",
  // Like `poll_oneoff`, it has code of its own at the program's end.
  ppoll: "s48#2 b32 *4 *8",
  reboot: "i",
  signalfd: "i *8 i",
  sigtimedwait: "*8 *4 *24 *16",
  timerfd_create: "i i",
  timerfd_gettime: "i *32",
  timerfd_settime: "i i *32 *32",
  tty_open_peer: "i i *4",
  tty_openpt: "i *4",
}
/** No program behind a lane has the graphics card, so nothing is copied. The kernel's end answers that, as for any program without one. */
const GPU: Readonly<Record<string, string>> = {
  open: "i i",
  append: "i i i",
  completions: "i i i I i",
  payload: "i i i i",
  close: "i",
}
const WORD_BYTES = 4
const TERMIOS_BYTES = TermiosWord.WORDS * WORD_BYTES
const WINSIZE_BYTES = 8
/**
 * How many bytes the last argument of `tty_ioctl` points to. With every other request it is a number, such as the flags of
 * TIOCGPTPEER, and the kernel has to get that as it is.
 */
export const REQUEST_BYTES: ReadonlyMap<Ioctl, number> = new Map([
  [Ioctl.TCGETS, TERMIOS_BYTES],
  [Ioctl.TCSETS, TERMIOS_BYTES],
  [Ioctl.TCSETSW, TERMIOS_BYTES],
  [Ioctl.TCSETSF, TERMIOS_BYTES],
  [Ioctl.TIOCGWINSZ, WINSIZE_BYTES],
  [Ioctl.TIOCSWINSZ, WINSIZE_BYTES],
  [Ioctl.TIOCGPGRP, WORD_BYTES],
  [Ioctl.TIOCSPGRP, WORD_BYTES],
  [Ioctl.TIOCGSID, WORD_BYTES],
  [Ioctl.TIOCGPTN, WORD_BYTES],
  [Ioctl.TIOCSPTLCK, WORD_BYTES],
  [Ioctl.TIOCGPTLCK, WORD_BYTES],
  [Ioctl.FIONREAD, WORD_BYTES],
])
/** It answers a positive errno, and the others of its module a negative one. */
const POSITIVE = "runtime_proc.children_cpu_time"
/** They answer a negative errno, as nearly all of `runtime_proc` does, and the others of their module a positive one. */
const NEGATIVE: ReadonlySet<string> = new Set([
  "runtime_fs.inotify_add_watch",
  "runtime_fs.inotify_init1",
  "runtime_fs.inotify_rm_watch",
])
/** An errno as this import answers it. */
export function failureOf(key: string, errno: number): number {
  const isNegative = key.startsWith("runtime_proc.") ? key !== POSITIVE : NEGATIVE.has(key)
  return isNegative ? -errno : errno
}

/** Calls that every lane has, also when the program does not import them, for the code that it brings along. */
const FOR_ADAPTERS: Readonly<Record<string, readonly string[]>> = {
  wasi_snapshot_preview1: [
    "fd_close",
    "fd_fdstat_get",
    "fd_fdstat_set_flags",
    "fd_read",
    "fd_write",
    "path_filestat_get",
    "path_open",
    "path_readlink",
    "poll_oneoff",
    "proc_exit",
  ],
  runtime_fs: [
    "inotify_add_watch",
    "inotify_init1",
    "inotify_rm_watch",
    "path_access",
    "path_filestat_ext",
  ],
  runtime_net: Object.keys(NET),
  runtime_proc: [
    "claim_signal",
    "exec",
    "fd_cloexec",
    "fd_dup",
    "getpgid",
    "kill_group",
    "pipe2",
    "signal",
    "sigsuspend",
    "spawn",
    "tty_ioctl",
    "waitid",
    "__waffle_fatal",
  ],
}
export const ALWAYS: readonly GuestImport[] = Object.entries(FOR_ADAPTERS).flatMap(
  ([module, names]) => names.map((name) => ({ module, name })),
)

export enum Kind {
  I32,
  I64,
  /** A pointer to `bytes` bytes. */
  Fixed,
  /** A pointer, and how many values of `bytes` bytes. */
  Input,
  Output,
  /** The same, and argument `filled` points to how many of them the call has written. */
  Partial,
  /** A pointer, and a pointer to its length. */
  Sized,
}
export interface Part {
  readonly kind: Kind
  /** Its place among the arguments. */
  readonly at: number
  readonly bytes: number
  /** The argument that says how many values there are, or that points to the length. */
  readonly count: number
  readonly filled: number
  /** Of a pointer: the kernel gets a place there also when it is null. */
  readonly hasPlace: boolean
}
/** What the lane does for an import. */
export interface Shape {
  /** In the order in which they get their room in the window. */
  readonly parts: readonly Part[]
  /** For each argument, whether it is an i64. */
  readonly wide: readonly boolean[]
}
const KINDS: Readonly<Record<string, Kind>> = {
  i: Kind.I32,
  I: Kind.I64,
  "*": Kind.Fixed,
  "?": Kind.Fixed,
  s: Kind.Input,
  b: Kind.Output,
  v: Kind.Sized,
}
const PAIRS: ReadonlySet<Kind> = new Set([Kind.Input, Kind.Output, Kind.Partial, Kind.Sized])

/** The size of a value, and another argument that belongs to this one. */
const MARK = /^(\d*)(?:([@#])(\d+))?$/

function partOf(mark: string, at: number): Part {
  const [, bytes, sign, other] = MARK.exec(mark.slice(1))!
  const isPartial = sign === "@"
  return {
    kind: isPartial ? Kind.Partial : KINDS[mark[0]!]!,
    at,
    bytes: bytes ? Number(bytes) : 1,
    count: sign === "#" ? Number(other) : at + 1,
    filled: isPartial ? Number(other) : 0,
    hasPlace: mark[0] === "?",
  }
}
function parse(shape: string): Shape {
  const parts: Part[] = []
  const wide: boolean[] = []
  for (const mark of shape === "" ? [] : shape.split(" ")) {
    const part = partOf(mark, wide.length)
    parts.push(part)
    wide.push(part.kind === Kind.I64)
    if (PAIRS.has(part.kind) && part.count === part.at + 1) wide.push(false)
  }
  // Those that say where their count is come after it, so that they know its place in the window.
  const isLast = ({ kind }: Part): boolean => kind === Kind.Partial
  return { parts: parts.filter((part) => !isLast(part)).concat(parts.filter(isLast)), wide }
}
const parsed = (space: string, shapes: Readonly<Record<string, string>>): [string, Shape][] =>
  Object.entries(shapes).map(([name, shape]) => [`${space}.${name}`, parse(shape)])

export const SHAPES: ReadonlyMap<string, Shape> = new Map(
  parsed("wasi_snapshot_preview1", WASI).concat(
    parsed("runtime_fs", FS),
    parsed("runtime_net", NET),
    parsed("runtime_proc", PROC),
    parsed("runtime_gpu", GPU),
  ),
)
