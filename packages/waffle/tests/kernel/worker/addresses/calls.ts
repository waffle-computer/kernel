/** A call of each import that takes an address, with the descriptors that `every-address.test.ts` makes first. */

/** An address, and what the program puts there before the call. Nothing means zeros, or room for what the call writes. */
export interface Place {
  readonly bytes: readonly number[]
}
export type Argument = number | bigint | Place

export const text = (value: string): readonly number[] =>
  Array.from(new TextEncoder().encode(value))
const words = (...values: readonly number[]): readonly number[] =>
  Array.from(new Uint8Array(new Uint32Array(values).buffer))

/** The first descriptors of a program, in the order in which it gets them. */
export enum Fd {
  FOLDER = 3,
  /** What was sent into `OTHER_END` waits here. */
  STREAM = 4,
  OTHER_END = 5,
  FILE = 6,
  /** A connection waits here. */
  LISTENER = 7,
  CONNECTED = 8,
  EPOLL = 9,
  TIMER = 10,
  TERMINAL = 11,
  WATCHES = 12,
}
export enum Name {
  /** Open already. */
  OPENED = "work/opened",
  FILE = "work/file",
  FOLDER = "work/folder",
  LINK = "work/link",
  NEW = "work/new",
}
/** What a list of one piece names, and where the test keeps things of its own. No call gets it. */
export enum Low {
  DATA = 1024,
  NAME = 1088,
  NAME_LENGTH = 1152,
  PATH = 1216,
  RESULT = 1280,
}

const PLACE: Place = { bytes: [] }
/** How many bytes there are at the place before. */
const ROOM = 128
/** These calls want to hear exactly how large their records are. */
const [STAT_BYTES, ROOM_BYTES, SYSTEM_BYTES] = [96, 88, 64]
const LENGTH: Place = { bytes: words(ROOM) }
const PIECE: Place = { bytes: words(Low.DATA, 4) }
const path = (name: Name): readonly [Place, number] => [{ bytes: text(name) }, name.length]
const [FILE, FOLDER, LINK, NEW] = [Name.FILE, Name.FOLDER, Name.LINK, Name.NEW].map(path) as [
  readonly [Place, number],
  readonly [Place, number],
  readonly [Place, number],
  readonly [Place, number],
]
/** Port 1 of this computer. */
const ADDRESS: readonly [Place, number] = [{ bytes: [1, 0, 1, 127, 0, 0, 1] }, 7]
/** To read and to write. */
export const RIGHTS = 0x42n
const FOLLOW = 1
const [ANY_USER, NOW] = [0o644, 2]
const [READ_WRITE, WINDOW_SIZE] = [2, 0x5413]
const [SOCKET_LEVEL, REUSE_ADDRESS, TYPE] = [1, 2, 3]
const [ADD, OPEN_FILES, CHILD_ENDED, WRITTEN] = [1, 7, 4, 2]

export const CALLS: Readonly<Record<string, readonly Argument[]>> = {
  args_get: [PLACE, PLACE],
  args_sizes_get: [PLACE, PLACE],
  environ_get: [PLACE, PLACE],
  environ_sizes_get: [PLACE, PLACE],
  clock_res_get: [0, PLACE],
  clock_time_get: [0, 0n, PLACE],
  fd_fdstat_get: [Fd.FILE, PLACE],
  fd_filestat_get: [Fd.FILE, PLACE],
  fd_pread: [Fd.FILE, PIECE, 1, 0n, PLACE],
  fd_prestat_dir_name: [Fd.FOLDER, PLACE, ROOM],
  fd_prestat_get: [Fd.FOLDER, PLACE],
  fd_pwrite: [Fd.FILE, PIECE, 1, 0n, PLACE],
  fd_read: [Fd.FILE, PIECE, 1, PLACE],
  fd_readdir: [Fd.FOLDER, PLACE, ROOM, 0n, PLACE],
  fd_seek: [Fd.FILE, 0n, 0, PLACE],
  fd_tell: [Fd.FILE, PLACE],
  fd_write: [Fd.FILE, PIECE, 1, PLACE],
  path_create_directory: [Fd.FOLDER, ...NEW],
  path_filestat_get: [Fd.FOLDER, FOLLOW, ...FILE, PLACE],
  path_filestat_set_times: [Fd.FOLDER, FOLLOW, ...FILE, 0n, 0n, NOW],
  path_link: [Fd.FOLDER, 0, ...FILE, Fd.FOLDER, ...NEW],
  path_open: [Fd.FOLDER, 0, ...FILE, 0, RIGHTS, RIGHTS, 0, PLACE],
  path_readlink: [Fd.FOLDER, ...LINK, PLACE, ROOM, PLACE],
  path_remove_directory: [Fd.FOLDER, ...FOLDER],
  path_rename: [Fd.FOLDER, ...FILE, Fd.FOLDER, ...NEW],
  path_symlink: [...FILE, Fd.FOLDER, ...NEW],
  path_unlink_file: [Fd.FOLDER, ...FILE],
  // Zeros ask for a time that has come already.
  poll_oneoff: [PLACE, PLACE, 1, PLACE],
  random_get: [PLACE, ROOM],

  chdir: FOLDER,
  fd_filestat_ext: [Fd.FILE, PLACE, STAT_BYTES],
  fd_get_seals: [Fd.FILE, PLACE],
  fd_lock: [Fd.FILE, 0, 1, 0, 0n, 0n, PLACE],
  fd_statfs: [Fd.FILE, PLACE, ROOM_BYTES],
  getcwd: [PLACE, ROOM, PLACE],
  inotify_add_watch: [Fd.WATCHES, ...FILE, WRITTEN],
  memfd_create: [...FILE, 0, PLACE],
  nprocessors: [PLACE],
  path_access: [Fd.FOLDER, ...FILE, 0, 0],
  path_create_directory_mode: [Fd.FOLDER, ...NEW, ANY_USER],
  path_filestat_ext: [Fd.FOLDER, FOLLOW, ...FILE, PLACE, STAT_BYTES],
  path_filestat_set_mode: [Fd.FOLDER, ...FILE, FOLLOW, ANY_USER],
  path_mkfifo: [Fd.FOLDER, ...NEW, ANY_USER],
  path_open_mode: [Fd.FOLDER, 0, ...FILE, 0, RIGHTS, RIGHTS, 0, ANY_USER, PLACE],
  path_statfs: [Fd.FOLDER, FOLLOW, ...FOLDER, PLACE, ROOM_BYTES],
  path_truncate: [Fd.FOLDER, ...FILE, 0n],
  sysinfo: [PLACE, SYSTEM_BYTES],
  umask: [0, PLACE],
  uname_release: [PLACE, ROOM],

  children_cpu_time: [PLACE],
  claim_signal: [PLACE],
  clock_nanosleep: [0, 0, PLACE, PLACE],
  epoll_ctl: [Fd.EPOLL, ADD, Fd.STREAM, PLACE],
  epoll_pwait: [Fd.EPOLL, PLACE, 1, 0n, PLACE, PLACE],
  // Zeros name no program.
  exec: [PLACE, 12],
  exec_access: [...FILE, ...FOLDER],
  itimer_get: [0, PLACE],
  itimer_set: [0, PLACE, PLACE],
  pipe: [PLACE],
  pipe2: [PLACE, 0],
  poll: [PLACE, 1, 0, PLACE],
  ppoll: [PLACE, PLACE, 1, 0, 0],
  prlimit: [0, OPEN_FILES, PLACE, PLACE],
  signal_mask: [0, PLACE, PLACE],
  signal_pending: [PLACE],
  signalfd: [-1, PLACE, 0],
  sigtimedwait: [PLACE, PLACE, PLACE, PLACE],
  spawn: [PLACE, ROOM],
  timerfd_gettime: [Fd.TIMER, PLACE],
  timerfd_settime: [Fd.TIMER, 0, PLACE, PLACE],
  tty_ioctl: [Fd.TERMINAL, WINDOW_SIZE, PLACE],
  tty_open_peer: [Fd.TERMINAL, READ_WRITE, PLACE],
  tty_openpt: [READ_WRITE, PLACE],
  wait_job: [0, 0, PLACE],
  waitid: [0, 0, CHILD_ENDED, PLACE],

  accept4: [Fd.LISTENER, PLACE, LENGTH, 0, PLACE],
  bind: [Fd.CONNECTED, ...ADDRESS],
  connect: [Fd.CONNECTED, ...ADDRESS],
  getpeername: [Fd.CONNECTED, PLACE, LENGTH],
  getsockname: [Fd.LISTENER, PLACE, LENGTH],
  getsockopt: [Fd.STREAM, SOCKET_LEVEL, TYPE, PLACE, LENGTH],
  recv: [Fd.STREAM, PLACE, ROOM, 0, PLACE],
  recvfrom: [Fd.STREAM, PLACE, ROOM, 0, PLACE, LENGTH, PLACE, PLACE],
  recvmsg: [Fd.STREAM, PLACE, ROOM, 0, PLACE, LENGTH, PLACE, 1, PLACE, PLACE, PLACE],
  send: [Fd.OTHER_END, PLACE, ROOM, 0, PLACE],
  sendmsg: [Fd.OTHER_END, PLACE, ROOM, 0, ...ADDRESS, PLACE, 0, PLACE],
  sendto: [Fd.OTHER_END, PLACE, ROOM, 0, ...ADDRESS, PLACE],
  setsockopt: [Fd.STREAM, SOCKET_LEVEL, REUSE_ADDRESS, PLACE, 4],
  socket: [1, 1, 0, PLACE],
  socketpair: [3, 1, 0, PLACE],
}
/** It waits for a signal, and none comes. */
export const LEFT_OUT: readonly string[] = ["sigsuspend"]
