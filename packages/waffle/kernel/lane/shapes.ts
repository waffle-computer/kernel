import type { GuestImport } from "../abi/imports.ts"

/**
 * What each import does with the program's memory, one letter or mark per argument, so that the lane can copy just that:
 * `i` an i32, `I` an i64, `*24` a pointer to 24 bytes or null, `s` a pointer that is followed by the length to read
 * there, and `b` the same for bytes to write. Results are copied back whole, because the window starts as a copy.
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
  // These five have code of their own at the program's end.
  fd_pread: "i i i I i",
  fd_pwrite: "i i i I i",
  fd_read: "i i i i",
  fd_write: "i i i i",
  poll_oneoff: "i i i i",
  fd_readdir: "i b I *4",
  fd_renumber: "i i",
  fd_seek: "i I i *8",
  fd_sync: "i",
  fd_tell: "i *8",
  path_create_directory: "i s",
  path_filestat_get: "i i s *64",
  path_filestat_set_times: "i i s I I i",
  path_link: "i i s i s",
  path_open: "i i s i I I i *4",
  path_readlink: "i s b *4",
  path_remove_directory: "i s",
  path_rename: "i s i s",
  path_symlink: "s i s",
  path_unlink_file: "i s",
  proc_exit: "i",
  sched_yield: "",
  fd_advise: "i I I i",
  clock_res_get: "i *8",
}
const FS: Readonly<Record<string, string>> = {
  chdir: "s",
  cwd_route: "",
  fd_filestat_ext: "i b",
  fd_statfs: "i b",
  getcwd: "b *4",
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
}
const PROC: Readonly<Record<string, string>> = {
  __waffle_fatal: "",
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
  release_start_status: "",
  setpgid: "i i",
  setsid: "",
  signal: "i i",
  signal_mask: "i *8 *8",
  // Like `exec`, it has code of its own at the program's end.
  spawn: "i i",
  sigsuspend: "s",
  start_status: "",
  thread_id: "",
  thread_id_of: "i",
  thread_kill: "i i",
  // The commands of docs/host-abi.md take at most a `termios` of 60 bytes.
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
}

/** Calls that every lane has, also when the program does not import them, for the code that it brings along. */
export const ALWAYS: readonly GuestImport[] = [
  "fd_fdstat_get",
  "fd_fdstat_set_flags",
  "fd_read",
  "fd_write",
  "path_filestat_get",
  "path_readlink",
  "poll_oneoff",
]
  .map((name) => ({ module: "wasi_snapshot_preview1", name }))
  .concat(
    [
      "claim_signal",
      "getpgid",
      "kill_group",
      "pipe2",
      "signal",
      "sigsuspend",
      "spawn",
      "tty_ioctl",
      "waitid",
      "__waffle_fatal",
    ].map((name) => ({ module: "runtime_proc", name })),
    { module: "runtime_fs", name: "path_access" },
  )

export enum Kind {
  I32,
  I64,
  /** A pointer to `bytes` bytes. */
  Fixed,
  /** A pointer and a length. */
  Input,
  Output,
}
export interface Part {
  readonly kind: Kind
  readonly bytes: number
}
const KINDS: Readonly<Record<string, Kind>> = {
  i: Kind.I32,
  I: Kind.I64,
  s: Kind.Input,
  b: Kind.Output,
}

function parse(shape: string): readonly Part[] {
  if (shape === "") return []
  return shape
    .split(" ")
    .map((mark) =>
      mark.startsWith("*")
        ? { kind: Kind.Fixed, bytes: Number(mark.slice(1)) }
        : { kind: KINDS[mark]!, bytes: 0 },
    )
}
const parsed = (
  space: string,
  shapes: Readonly<Record<string, string>>,
): [string, readonly Part[]][] =>
  Object.entries(shapes).map(([name, shape]) => [`${space}.${name}`, parse(shape)])

export const SHAPES: ReadonlyMap<string, readonly Part[]> = new Map(
  parsed("wasi_snapshot_preview1", WASI).concat(
    parsed("runtime_fs", FS),
    parsed("runtime_proc", PROC),
  ),
)
