/**
 * Every function that the kernel's module offers has a stop test, or a reason why it needs none. A function that somebody adds
 * isn't in the lists, and this says so. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/listed.ts`.
 *
 * `LAB_REACHED` names an empty folder in which the other scripts have left which places they came to. Then this also names each
 * line that changes the tables and that none of them came to, with its function. No test has seen that such a line has the lock
 * and has written down what it changes.
 */
import { readdirSync } from "node:fs"
import { STOPS } from "../../../../../lab/combined/core/stops.ts"
import { coreFile } from "./files.ts"
import { STOPPED } from "./stopped.ts"
import { isStore, ownerOf, readSites } from "./store-check.ts"

/** Which cases stop in the middle of a function. Those that several share are named once for each. */
const STOPPED_IN: Readonly<Record<string, readonly string[]>> = {
  condemn: ["tell another Worker to stop, and be lost"],
  take_over: ["bury another Worker, and be lost"],
  bury: ["bury another Worker, and be lost", "bury a Worker that was told to stop, and be lost"],
  revive: ["give the number of a Worker to a new one, and be lost"],
  end_disk_waits: ["say that the disk Worker is gone, and be lost"],
  open: [
    "open a file",
    "make a file",
    "empty a file",
    "empty a file of some pages",
    "open a file that is watched",
    "make a file where somebody watches",
    "empty a file that is watched",
    "open a file of /proc",
    "open both ends of a FIFO",
  ],
  open_staged: ["open a file for a child"],
  finish_open_for: ["open a FIFO for a child, whose other end is open"],
  chdir_staged: ["the directory of a child"],
  close: [
    "close one of two",
    "close the last",
    "close a socket",
    "close a listener that has a connection",
    "close an eventfd that two epolls watch",
    "close an epoll that watches all kinds of files",
    "close an inotify with watches and news",
    "close one of two descriptors of a process",
    "close it before its last piece",
    "close the last of a FIFO",
    "close the last descriptor of a file with locks",
    "close a file that is watched",
    "close a file that is watched, and be lost",
    "close a socket that is watched, while somebody has a lock on a file",
  ],
  socket: ["make a socket", "make a socket for datagrams"],
  socket_pair: ["make a pair of sockets"],
  bind: ["bind to a port", "bind to a name", "bind to a path"],
  listen: ["listen without a port"],
  connect: [
    "connect to somebody who waits",
    "connect to a name",
    "connect to a path",
    "connect to a listener that is full",
    "connect that doesn't wait and is refused",
    "connect that is refused at once and hears of it later",
    "connect a socket that two epolls watch",
    "hear that nobody took a connection, with a watch",
  ],
  accept: ["accept a connection, for somebody who waits for room", "accept when nobody comes"],
  shutdown: ["shut down a connection for somebody who waits"],
  option: ["take the error of a socket"],
  set_option: ["set an option"],
  send: [
    "send a datagram",
    "send a datagram to somebody who waits",
    "send a large datagram",
    "send a datagram to a port that nobody has",
  ],
  receive: ["receive a datagram", "receive a large datagram", "receive when nothing comes"],
  peek: ["look into a socket in a thread that has to wait"],
  dup: [
    "dup",
    "dup over the last descriptor of a file with locks",
    "dup onto the last of an eventfd that two epolls watch",
    "dup onto the last of a file that is watched",
    "copy a file onto one that is watched, and be lost",
  ],
  mask: ["block a signal"],
  stat: ["stat"],
  stat_into: ["stat"],
  fork: ["fork", "fork in a thread", "fork with limits"],
  spawn_child: [
    "spawn a child with a session",
    "spawn a child with a group, a mask and no handlers",
  ],
  pipe: ["pipe"],
  pipes: ["several pipes of the page"],
  end_resting: ["end a Worker that rests"],
  read: [
    "read a part",
    "read everything",
    "read of several steps in a thread",
    "read in a thread that has to wait",
    "read in a thread that waits for the disk",
    "read that an epoll hears of",
    "read of a timer that is due",
    "read of a timer that has to wait",
    "read an eventfd that others wait to write",
    "read an eventfd in a thread that has to wait",
    "read a signalfd",
    "read a file that is watched",
    "tell of a change in the next block",
    "read what has changed",
    "read the last of a block",
    "read what has changed in a thread that has to wait",
    "read of a socket",
    "read of a socket in a thread that has to wait",
    "read a file of /proc",
    "read a piece of a file of /proc",
    "read its next piece",
    "read its last piece",
    "read a piece of it from the start again",
    "read how long the machine runs",
  ],
  read_nothing: ["read no bytes in a thread that has to wait"],
  write: [
    "write a little",
    "write much",
    "write of several steps in a thread",
    "write in a thread that has to wait",
    "write that an epoll of an epoll hears of",
    "write an eventfd that others wait to read",
    "write an eventfd that is full",
    "write to a socket",
    "write to a socket that is full, in a thread",
    "give a process a name",
    "write over several pages of a file",
    "write a file that is watched",
    "write a file that has no name any more",
    "pwrite",
  ],
  poll: [
    "poll that has to wait for each kind of file",
    "poll of a timer that is due",
    "poll of an epoll that watches a signal",
  ],
  make: [
    "make an eventfd",
    "make a timer",
    "make a signalfd",
    "make an epoll",
    "make an inotify",
    "make a descriptor of a process",
  ],
  watch_file: ["watch a file", "watch a first file", "watch a file for something else"],
  stop_watching_file: ["watch a file no more"],
  watch_for_page: ["let the page have a watcher"],
  set_timer: ["set a timer that somebody waits for"],
  look_at_timer: ["look at a timer that is due"],
  read_signals: ["let a signalfd read other signals"],
  epoll_control: [
    "watch a pipe that has something",
    "watch a full pipe, a timer and an epoll",
    "watch a timer that is due in another way",
    "watch one of three no more",
  ],
  epoll_wait: [
    "epoll tells of all kinds of files",
    "epoll tells of changes",
    "epoll tells once",
    "epoll that has to wait",
  ],
  lock: [
    "flock",
    "flock that waits",
    "flock that gives up the old lock and gets no other",
    "unlock the middle of some bytes",
    "lock bytes beside and over others",
    "wait for bytes of another process",
  ],
  unlock_ranges: ["the page drops the ranges of a file"],
  finish_open: ["open a FIFO that nobody has, and wait", "open the other end of a FIFO"],
  let_go: [
    "read of several steps in a thread",
    "write of several steps in a thread",
    "a handler ends a wait for bytes",
    "a handler ends an open of a FIFO that waits",
    "let go of the two files of a call",
  ],
  keep_starts: ["stat in a thread that has to wait for names"],
  mknod: [
    "mkdir",
    "mkdir with a long name, where others were",
    "mkfifo",
    "mkdir where somebody watches",
  ],
  symlink: ["symlink", "symlink with a long text"],
  link: ["link", "link into an empty directory", "link a file that is watched"],
  rename: [
    "rename",
    "rename of a directory into another",
    "rename within a long path",
    "rename onto another",
    "rename onto one that somebody has open",
    "rename onto an empty directory",
    "rename a file that is watched onto another one",
  ],
  remove: [
    "unlink",
    "unlink of a link",
    "unlink of a long name",
    "unlink of one of two names",
    "unlink of a file that is open",
    "unlink of a file whose bytes are not here",
    "rmdir",
    "rmdir where somebody works",
    "unlink a file that is watched",
    "unlink the only file that is watched",
    "rmdir of a directory that is watched",
  ],
  reap: ["unlink of a file that takes several steps"],
  mount: ["mount a volume", "mount /proc"],
  unmount: ["unmount a volume with files"],
  sweep: ["unmount a volume with files"],
  whole_text: ["read it for the page"],
  fstat: ["fstat", "fstat of a file that others have"],
  fstat_into: ["fstat"],
  access: ["access"],
  chmod: ["chmod", "chmod of a directory"],
  chmod_open: ["fchmod"],
  set_times: ["futimens"],
  set_times_at: ["utimensat"],
  seek: ["seek", "seek in a file that others have"],
  leave_position: ["read that finds no place for its end"],
  read_at: ["pread", "pread of several steps in a thread"],
  take_pages: ["long write", "long write in a thread"],
  write_pages: ["long write", "long write in a thread", "long write at the end of a full file"],
  give_pages_back: ["what an exception has left of a long write"],
  truncate: [
    "ftruncate to less",
    "ftruncate to more",
    "ftruncate of a file that takes several steps, in a thread",
  ],
  truncate_at: ["truncate", "truncate of a file that takes several steps"],
  list: ["list"],
  readlink: ["readlink"],
  save: ["fsync that has to wait"],
  save_all: ["sync that has to wait"],
  ask: [
    "stat that waits for a name of the page, in a thread",
    "rename of a name that the page doesn't have, in a thread",
  ],
  ask_disk: ["stat that has to wait for names"],
  is_brought: ["stat that has to wait for names"],
  saved: ["fsync that has to wait"],
  close_program: ["close the program that was read"],
  wait: ["wait for one that has ended", "collect a child that descriptors stand for"],
  wait_into: ["wait for one that has ended"],
  prlimit: ["set a limit", "set the limit of descriptors"],
  prlimit_into: ["set a limit", "set the limit of descriptors"],
  end: [
    "exit",
    "exit of the last that has a pipe",
    "exit of the last that has a pair of sockets",
    "exit of the last that has files that are watched",
    "exit of the last that has a listener with a connection",
    "exit of the last that has datagrams",
    "end of a thread",
    "exit of one that descriptors stand for",
    "exit while an open of a FIFO waits",
    "end of a thread that was waiting for bytes",
    "leave with a signal whose handler has not begun",
  ],
  kill: [
    "kill",
    "kill with SIGCHLD",
    "kill that stops",
    "kill that lets a program go on",
    "kill that stops a program before the next one",
    "kill of a program whose next one can't begin any more",
  ],
  kill_group: ["kill a group"],
  setpgid: ["setpgid"],
  setsid: ["setsid"],
  dispose: ["handle SIGCHLD", "take the handler from a signal that waits"],
  thread_kill: ["send a thread a signal"],
  close_with_exec: ["close a file at exec"],
  set_flags: ["write a file at the end from now on", "a pipe that never waits from now on"],
  renumber: ["move a file to the number of another"],
  umask: ["another umask"],
  chdir: [
    "chdir",
    "chdir out of a directory where a child works too",
    "chdir into /proc",
    "chdir out of /proc",
  ],
  fchdir: ["fchdir"],
  retire: ["the last call of a thread"],
  enter_wait: ["wait for a word"],
  waited: ["wait for a word until it is late"],
  leave_wait: ["wait for a word, and leave"],
  wake_at: ["wake two of three threads"],
  send_job: ["give a process to another Worker"],
  next_job: ["take a process"],
  finish_job: ["finish a job"],
  add_program: ["learn a program"],
  reserve: ["reserve blocks"],
  release_blocks: ["give blocks back"],
  prepare_exec: ["begin a program"],
  replace: ["begin a program in one of two threads"],
  spawn_thread: ["another thread"],
  hold_threads: ["hold the other threads"],
  release_threads: ["let the other threads go on"],
  forget_child: ["forget a child"],
  add_memory: ["a memory that this Worker has made"],
  release_memory: ["give a memory back"],
  take_memory: ["take a free memory"],
  learn_memory: ["learn a memory"],
  pass_memory: ["lend a memory to a child"],
  set_mask: ["another mask"],
  suspend: ["wait with another mask"],
  end_suspend: ["take the own mask back"],
  set_suspended: ["put a wait aside for a handler"],
  critical: ["begin a part that no signal cuts short", "end a part that no signal cuts short"],
  claim_signal: ["a signal to handle"],
  alarm_into: ["set an alarm", "stop the alarm"],
  ring_alarm: ["the alarm rings", "the alarm rings, and will again"],
  take_signal: ["take a signal that waits"],
  take_signal_into: ["take a signal that waits"],
  wake_again: ["say again that a thread was woken"],
  stood_still: ["the last thread of a stopped program stands still"],
  create_host: ["a process of the page"],
  settle_in: ["the page's process begins in the root directory"],
  open_program: ["open the file of a program"],
  keep_program: ["keep the open file of a program"],
  forget_program: ["close the open file of a program"],
  signal_group: ["the page signals a group"],
  start_for: ["start a program of the page", "start process number 1 for the page"],
  end_app: ["signal an app"],
  has_begun: ["a program of the page has begun"],
  be_first: ["be the first process"],
  reboot: ["turn a system off"],
  force_stop: ["stop a system"],
  end_everybody: ["end all programs"],
}
/** Another script stops in the middle of these. */
const STOPPED_BY: Readonly<Record<string, string>> = {
  abandon: "second-module.ts, because a call that was cut off comes before it",
}
/** These change nothing that another Worker relies on. */
const CHANGE_NOTHING: Readonly<Record<string, string>> = {
  getcwd: "it only looks",
  version: "a number of the build",
  staged: "an address",
  put: "bytes for the stage, which is the Worker's own",
  put_long: "bytes for the stage",
  take: "bytes from the stage",
  take_long: "bytes from the stage",
  asked_over: "the question of the thread, which only its own Worker writes",
  answer: "one word, and then a wake, and nobody waits any more when the page is gone",
  file_over: "the row for questions to the disk, which is the process's own",
  is_called: "it only looks at the signals of the thread",
  holds_back: "it only looks at the signals of the thread",
  held_signals: "it only looks at the signals of the thread",
  pause: "it only tells the wake word of the thread",
  look_at: "a number that the Worker left for itself",
  limit: "a number that the Worker left for itself",
  address: "it only reads the stage",
  own_address: "bytes for the stage",
  name_of: "bytes for the stage",
  socket_type: "a hint, which it reads without the lock",
  rest: "a number of the Worker's own",
  rest_at: "another one",
  find_program: "it only reads",
  opened_program: "it only reads",
  read_program: "it only reads",
  getpid: "it only reads",
  getppid: "it only reads",
  getpgid: "it only reads",
  getsid: "it only reads",
  disposition: "it only reads",
  app_count: "it only reads",
  closes_with_exec: "it only reads",
  fdstat: "it only reads",
  thread_id: "it only reads",
  dismiss_all: "it only tells all Workers to stop, and nobody uses the tables after that",
  count_memory: "one word of the Worker's own, which is cleared when somebody buries it",
  reserve_memory: "the same word",
  set_memory_pages: "one word, which only the programs in the memory use",
  grow_memory: "the same word",
  begin_starving: "a bit of the Worker's own, which is cleared when somebody buries it",
  end_starving: "the same bit",
  be_ready: "one word of the Worker's own",
  set_idle:
    "two words of the Worker's own, and the one that is first says nothing without the other",
  set_load: "one word of the Worker's own",
  set_active: "one word of the Worker's own",
  set_spare: "one word of the Worker's own",
  set_running: "one word of the thread's own",
  demand_worker: "the page looks once more",
  set_room: "one word of the page's own",
  allow: "one word of the page's own",
  runs: "what `/proc` tells about a process, whose sequence word is odd until the next change when this one is cut short",
}

/** Functions of the source with a line that no test comes to, and why that is so. */
const NOT_REACHED: Readonly<Record<string, string>> = {}
/** The lines that no test came to, by their functions. The compiler copies lines, and one of the copies is enough. */
async function missedLines(directory: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const sites = await readSites()
  const files = readdirSync(directory)
  const read = files.map(
    async (file) => (await Bun.file(`${directory}/${file}`).json()) as number[],
  )
  const reached = new Set((await Promise.all(read)).flat())
  const cameTo = new Set(sites.filter((_, index) => reached.has(index)).map(({ line }) => line))
  const missed = sites.filter((site) => isStore(site) && !cameTo.has(site.line))
  const byFunction = Map.groupBy(missed, ownerOf)
  return new Map(
    Array.from(byFunction, ([name, all]) => [
      name,
      Array.from(new Set(all.map(({ line }) => line))),
    ]),
  )
}

const wrong: string[] = []
const known = new Set(STOPS.concat(STOPPED))
for (const [name, cases] of Object.entries(STOPPED_IN))
  for (const one of cases)
    if (!known.has(one)) wrong.push(`${name}: there is no stop test "${one}"`)
const module = await WebAssembly.compile(await coreFile("plain/kernel.wasm"))
const offered = WebAssembly.Module.exports(module)
  .filter(({ kind }) => kind === "function")
  .map(({ name }) => name)
for (const name of offered)
  if (!(name in STOPPED_IN) && !(name in STOPPED_BY) && !(name in CHANGE_NOTHING))
    wrong.push(`${name}: no stop test. Add one to stopped.ts, and its name here`)
for (const name of Object.keys({ ...STOPPED_IN, ...CHANGE_NOTHING }))
  if (!offered.includes(name)) wrong.push(`${name}: the module doesn't offer it any more`)
const directory = process.env.LAB_REACHED
if (directory) {
  const missed = await missedLines(directory)
  for (const [name, lines] of missed)
    if (!(name in NOT_REACHED))
      wrong.push(`${name}: no test comes to ${lines.toSorted().join(", ")}`)
  for (const name of Object.keys(NOT_REACHED))
    if (!missed.has(name)) wrong.push(`${name}: the tests come to all of it by now`)
}
for (const line of wrong) console.log(`WRONG: ${line}`)
if (wrong.length === 0) console.log(`ok: ${offered.length} functions`)
process.exit(wrong.length === 0 ? 0 : 1)
