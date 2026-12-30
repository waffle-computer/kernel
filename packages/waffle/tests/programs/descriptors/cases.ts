/**
 * Descriptors: what copies share, which numbers they get, and the names that lead to them. Every line is what Linux
 * prints, unless a note says otherwise.
 */
import { type Case, lines, Shell } from "../case.ts"

const OPENED_BY_ANY_NAME = "only the core in Rust notes by which name it opens a file"
/** What a descriptor says that is open on a link itself. */
const ON_LINK =
  "a link, the same 1, read ELOOP, as a folder ENOTDIR, only the name ok, which has it too 1, access ok"
/** What `/dev/fd/N` and `/proc/self/fd/N` do alike. */
const REOPENS = [
  {
    scene: "offsets",
    about: "has a position of its own",
    out: lines(
      "the new one: abcdef",
      "the old one is at 2, the new one at 6",
      "without the old one: bcdef",
      "from one for writing: abcdef!, which is at 7",
    ),
  },
  {
    scene: "truncates",
    about: "empties the file and leaves the old position",
    out: lines("from one for reading, with O_TRUNC: ok", "the file: x, the old one is at 3"),
  },
  {
    scene: "flags",
    about: "has flags of its own",
    out: lines(
      "the file: Xbcd",
      "the new one: append 1, nonblock 1",
      "the old one: append 0, nonblock 0",
    ),
  },
  {
    scene: "unlinked",
    about: "finds a file without a name",
    out: lines("the unlinked one: abcdef"),
  },
  {
    scene: "modes",
    about: "asks for the permission of the file",
    out: lines(
      "a file only for writing, for reading: EACCES",
      "a file only for reading, with O_TRUNC: EACCES",
      "for both: EACCES",
      "no descriptor is left over: 1",
      "it still has: abcdef",
    ),
  },
  {
    scene: "pipes",
    about: "is the same pipe",
    out: lines("the new end: pi", "the old end: pe", "then: x, and the end: 1"),
  },
  {
    scene: "errors",
    about: "has these errors",
    out: lines(
      "a closed number: ENOENT",
      "O_DIRECTORY for a file: ENOTDIR",
      "O_CREAT and O_EXCL: EEXIST",
      "O_NOFOLLOW: ELOOP",
      "a slash behind it: ENOTDIR",
      "a slash and a dot: ENOTDIR",
      "a zero before the number: ENOENT",
      "a folder for writing: EISDIR",
      "a folder with O_TRUNC: EISDIR",
      "a folder: ok",
      "a file in it: ok",
      "no descriptor is left over: 1",
      "the file: abcdef",
    ),
  },
  {
    scene: "lowest",
    about: "takes the lowest free number",
    out: lines("the lowest free number: 1"),
  },
] as const
const reopens = ["/dev/fd/N", "/proc/self/fd/N"].flatMap((spelling) =>
  REOPENS.map(({ scene, about, out }): Case => ({
    name: `an open of ${spelling} ${about}`,
    script: `reopen ${scene} ${spelling}`,
    out,
  })),
)

/** A shell's output to `/dev/stdout` opens the file anew, so only `>` empties it, whatever the first opening was. */
const REDIRECTS = [
  { first: ">", second: ">", has: ["new"] },
  { first: ">", second: ">>", has: ["old", "new"] },
  { first: ">>", second: ">", has: ["new"] },
  { first: ">>", second: ">>", has: ["old", "new"] },
] as const
const redirects = [1, 2].flatMap((fd) =>
  REDIRECTS.map(({ first, second, has }): Case => {
    const name = fd === 1 ? "/dev/stdout" : "/dev/stderr"
    return {
      name: `${second} to ${name}, which was opened with ${first}`,
      script: `{ echo old >&${fd}; echo new ${second} ${name}; } ${fd}${first}f; cat f`,
      out: lines(...has),
      shells: [Shell.Dash, Shell.Bash],
    }
  }),
)

const first: readonly Case[] = [
  {
    name: "a parent and its child share the position and the flags",
    script: "flags processes",
    out: lines(
      "the child sees: both append nonblock",
      "the file: abcdEF",
      "the parent sees: both",
      "the file: XYcdEF",
      "exited with 0",
      "the parent sees: both append",
    ),
  },
  {
    name: "copies of a descriptor share the position and the flags, and not their end",
    script: "flags copies",
    out: lines(
      "the file: one two , both at 8 and 8",
      "after lseek of the copy the first gives: two ",
      "pread gives one, pwrite makes: ONE two ",
      "both are still at 8 and 8",
      "the first appends too: ONE two end, both append",
      "the copy after the close of the first: ok",
      "the first: EBADF",
      "the file: ONE two end!",
    ),
  },
  {
    name: "writes of two processes through one description all arrive whole",
    script: "flags together",
    out: lines("bytes 80000, torn 0, from the parent 40000"),
  },
  {
    name: "a copy of a descriptor that `exec` closes stays open",
    script: "flags close-on-exec",
    out: lines("the first 1, dup 0, F_DUPFD 0, dup2 0"),
  },
  {
    name: "a new file is open as it was asked for, whatever its mode is",
    script: "flags created",
    out: lines(
      "new, for writing and nonblock: writes nonblock",
      "new, for both and append: both append",
      "new, for reading: reads",
      "a write there: EBADF",
      "new, with no permission for anybody: a write: ok",
      "another open of it: EACCES",
    ),
  },
  {
    name: "`FIONREAD` says how much of a file is behind the position",
    script: "flags unread",
    out: lines("at the start: ok, 6", "after a seek of the copy: ok, 4", "at the end: ok, 0"),
    fails: { typescript: "it says ENOTTY for a file" },
  },
  {
    name: "`O_SYNC` stays with the descriptor",
    script: "flags synced",
    out: lines("O_SYNC: ok, kept 1"),
  },
  {
    name: "the current folder follows its new name, and not a new folder of the old one",
    script: "folders renamed",
    out: lines(
      "/work/moved: the first",
      "with a new folder of that name: /work/moved, the first",
      "fchdir: ok",
      "/work/b2: the second",
    ),
  },
  {
    name: "wrong folders, and too little room for `getcwd`",
    script: "folders errors",
    out: lines(
      "getcwd with too little room: ERANGE, nothing behind it: 1",
      "chdir to a file: ENOTDIR",
      "chdir to nothing: ENOENT",
      "fchdir to a file: ENOTDIR",
      "fchdir to a closed one: EBADF",
      "still /work/a",
    ),
  },
  {
    name: "a removed folder still leads to the one above",
    script: "folders removed",
    out: lines(
      "getcwd: ENOENT",
      "a new file: ENOENT",
      "another name: ENOENT",
      "the folder above: ok, ok, the same 1",
      "beside it: beside",
      "through the open folder: beside",
      "another name there: ENOENT",
    ),
  },
  {
    name: "a child moves alone, and its next program stays in the folder that was renamed",
    script: "folders child-moves",
    out: lines(
      "the child begins in /work",
      "and goes to /work/b",
      "the parent is in /work",
      "the new program is in /work/b2: the second",
      "exited with 0",
    ),
  },
  {
    name: "a folder behind a link is the one that it leads to",
    script: "folders links",
    out: lines("through a link: /work/a/deep", "and up: /work/a", "over a link and back: /work/b"),
  },
  {
    name: "`chmod` and `utimensat` take a dot and a slash at the end",
    script: "folders dots",
    out: lines(
      ".: chmod ok, utimensat ok, 750, 1000 and 2000.500",
      "./: chmod ok, utimensat ok, 740, 1001 and 2001.500",
      "sub/.: chmod ok, utimensat ok, 730, 1002 and 2002.500",
    ),
  },
  {
    name: "times before 1970 and after 2400 come back as they were",
    script: "long-ago",
    out: lines(
      "-1.999999999: ok, read -1.999999999, changed -1.999999999",
      "-1.999999998: ok, read -1.999999998, changed -1.999999998",
      "-86400.000000000: ok, read -86400.000000000, changed -86400.000000000",
      "0.000000000: ok, read 0.000000000, changed 0.000000000",
      "4294967296.000000005: ok, read 4294967296.000000005, changed 4294967296.000000005",
      "15032385535.000000000: ok, read 15032385535.000000000, changed 15032385535.000000000",
    ),
    fails: { new: "`utimensat` refuses times before 1970" },
  },
  {
    name: "a new descriptor gets the lowest free number",
    script: "numbers lowest",
    out: lines(
      "six are open",
      "open takes 1",
      "dup takes 1",
      "pipe takes 1 and 3",
      "F_DUPFD from the third on takes 4",
      "then from there on 6",
      "F_DUPFD from 40 on takes 40",
      "again: 41",
      "dup2 to 50: 50",
      "dup2 onto an open one: 40",
      "the next open takes 7",
    ),
  },
  {
    name: "the limit for descriptors holds for each way to make one",
    script: "numbers limits",
    out: lines(
      "dup2 to the last one: ok",
      "dup2 one above: EBADF",
      "dup2 far above: EBADF",
      "dup2 to -1: EBADF",
      "F_DUPFD from the limit on: EINVAL",
      "F_DUPFD from the last on: ok",
      "F_DUPFD again: EMFILE",
    ),
  },
  {
    name: "at the limit nothing can be opened, and a pipe that finds one free number takes none",
    script: "numbers full",
    out: lines(
      "at the limit, open: EMFILE",
      "the last one is 31",
      "dup: EMFILE",
      "socket: EMFILE",
      "pipe with none free: EMFILE",
      "pipe with one free: EMFILE",
      "both are untouched: 1",
      "the free one is still free: 1",
      "open takes 20",
      "pipe with two free takes 20 and 22",
      "and it works: x",
    ),
  },
  {
    name: "everybody may make files in `/dev/shm`",
    script: "numbers shm",
    out: lines(
      "/dev/shm: 1777",
      "a new file there: ok",
      "it has: hello",
      "unlink: ok",
      "then open: ENOENT",
    ),
    fails: {
      linux: "the test's container makes it with another mode",
      typescript: "there is no `/dev/shm` yet",
    },
  },
  {
    name: "a spawn swaps two descriptors",
    script: "spawn-swap",
    out: lines(
      "2: for reading, read ok, write EBADF",
      "9: for writing, read EBADF, write ok",
      "nothing else came along: 1",
      "exited with 0",
      "the parent has them as before:",
      "2: for writing, read EBADF, write ok",
      "9: for reading, read ok, write EBADF",
      "out has: xx",
    ),
  },
  {
    name: "a pipe belongs to whoever made it",
    script: "owners pipes",
    out: lines(
      "the end for reading: the user mine, the group mine, mode 600",
      "the end for writing: the user mine, the group mine, mode 600",
      "a copy: the user mine, the group mine, mode 600",
      "in a child: the user mine, the group mine, mode 600",
    ),
  },
  {
    name: "a socket belongs to whoever made it",
    script: "owners sockets",
    out: lines(
      "one of a pair: the user mine, the group mine, mode 777",
      "the other: the user mine, the group mine, mode 777",
      "a new one: the user mine, the group mine, mode 777",
      "one for datagrams: the user mine, the group mine, mode 777",
    ),
  },
  {
    name: "what no program made belongs to root",
    script: "owners others",
    out: lines(
      "eventfd: the user root's, the group root's, mode 600",
      "epoll: the user root's, the group root's, mode 600",
    ),
    fails: { linux: "root has no number of its own in the sandbox of the tests" },
  },
  {
    name: "`access` asks the file that a path-only descriptor names",
    script: "path-only access",
    out: lines(
      "a file, for reading: ok",
      "a file, for running: EACCES",
      "a locked file, whether it is there: ok",
      "a locked file, for reading: EACCES",
      "a locked folder, whether it is there: ok",
      "a locked folder, for searching: EACCES",
      "a folder without search, for reading: ok",
      "the same, for searching: EACCES",
    ),
  },
  {
    name: "the name of a path-only descriptor opens its file",
    script: "path-only open",
    out: lines("open: ok", "it has: plain", "open of a locked one: EACCES"),
  },
  {
    name: "a spawn opens path-only, and nothing is made or emptied",
    script: "path-only spawned",
    out: lines(
      "a file: path only 1, nonblock 0, read EBADF",
      "a link that isn't followed: a link 1, to plain",
      "a file in the folder: inner",
      "exited with 0",
      "the file has: plain",
      "O_CREAT makes nothing: ENOENT, ENOENT",
      "O_DIRECTORY for a file: ENOTDIR",
    ),
    fails: { typescript: "a link that was opened path-only can not be read" },
  },
  {
    name: "through a path-only descriptor nobody reads, writes or changes the file",
    script: "path-only has-no-bytes",
    out: lines(
      "read: EBADF",
      "pread: EBADF",
      "write: EBADF",
      "fchmod: EBADF",
      "F_SETLK: EBADF",
      "fstat: 5 bytes",
      "a copy: path only 1, one of dup2: 1",
    ),
  },
  {
    name: "a path-only descriptor refuses all that needs an open file",
    script: "path-only refuses",
    out: lines(
      "lseek: EBADF",
      "F_SETFL: EBADF",
      "ftruncate: EBADF",
      "futimens: EBADF",
      "fsync: EBADF",
      "fdatasync: EBADF",
      "posix_fallocate: EBADF",
      "flock: EBADF",
      "shutdown: EBADF",
      "epoll_ctl: EBADF",
      "poll: 1, POLLNVAL 1",
    ),
    fails: {
      new: "it lets `flock`, `futimens`, `fsync`, `lseek` and `F_SETFL` through, and others have another error",
    },
  },
  {
    name: "a path-only open makes and empties nothing, whatever its flags are",
    script: "path-only drops-flags",
    out: lines(
      "O_CREAT and O_EXCL: ENOENT",
      "it is there: ENOENT",
      "flags: path only 1, others 0",
      "the file has: plain",
      "O_DIRECTORY for a file: ENOTDIR",
      "O_DIRECTORY for a folder: ok",
      "O_CLOEXEC stays: 1",
    ),
  },
  {
    name: "a child uses the path-only descriptors of its parent",
    script: "path-only inherited",
    out: lines(
      "a child opens in the folder: inner",
      "and makes a file there: ok",
      "the link: ok",
      "it leads to target",
      "a list of the folder: EBADF",
      "exited with 0",
      "the parent still has it: ok",
    ),
    fails: { typescript: "a link that was opened path-only can not be read" },
  },
]
const AS_IT_IS_OPEN = "the name of a descriptor without a file is that very descriptor"
const RANDOM =
  "100000 bytes, each of the 256 is there: 1, the last are like the first: 0, at a place: 64, the same again: 0, none: 0, written: 3"
const OPENS = "r ok w ok trunc ok creat ok excl EEXIST dir ENOTDIR nofollow ELOOP path ok"
const every = (errno: string): string =>
  `r ${errno} w ${errno} trunc ${errno} creat ${errno} excl EEXIST dir ENOTDIR nofollow ELOOP path ok`
/** Names of descriptors for what has no name itself. */
const without: readonly Case[] = [
  {
    name: "a pipe or a terminal opens by the name of its descriptor, and nothing else without a file does",
    script: "itself ways",
    out: lines(
      `a pipe's end to read: ${OPENS}`,
      `a pipe's end to write: ${OPENS}`,
      `a socket: ${every("ENXIO")}`,
      `a program's side of a terminal: ${OPENS}`,
      `the other side: ${OPENS}`,
      ...["an eventfd", "a timer", "signals", "an epoll", "an inotify"].map(
        (what) => `${what}: ${every("EACCES")}`,
      ),
    ),
    fails: { typescript: AS_IT_IS_OPEN },
  },
  {
    name: "a pipe opens for both ways by the name of a descriptor",
    script: "itself both-ways",
    out: lines("a pipe for both: ok", "what it wrote: x"),
    fails: { new: "an open file of a pipe is one of its ends" },
  },
  {
    name: "a pipe that was opened by the name of a descriptor has flags of its own, and counts as an end",
    script: "itself pipes",
    out: lines(
      "nonblock: the new one 1, the old one 0",
      "what it wrote: x",
      "with the new writer: EAGAIN",
      "without: the end",
      "with another one: EAGAIN",
      "a write that nobody reads: EPIPE",
      "and with a reader: ok",
      "which has: a byte",
    ),
    fails: { typescript: AS_IT_IS_OPEN },
  },
  {
    name: "a process opens a pipe that only its parent has",
    script: "itself others",
    out: lines("a pipe of the parent: ok", "what comes: x", "the child exited with 0"),
    fails: { typescript: AS_IT_IS_OPEN },
  },
  {
    name: "a terminal opens anew by the name of its descriptor, and its other side is a new terminal",
    script: "itself terminals",
    out: lines("nonblock: the new one 1, the old one 0", "what it wrote: x", "another number: 1"),
    fails: { typescript: AS_IT_IS_OPEN },
  },
  {
    name: "both devices of random bytes fill as much as is asked for, and never say the same again",
    script: "itself random",
    out: lines(`/dev/random: ${RANDOM}`, `/dev/urandom: ${RANDOM}`),
  },
  {
    name: "nobody listens at a name in /proc, and whoever may not write there hears that first",
    script: "itself connects",
    out: lines("EACCES", "ECONNREFUSED", "ECONNREFUSED", "ECONNREFUSED"),
    fails: { typescript: "it asks for the rights of a link, and not of what that leads to" },
  },
  {
    name: "a terminal gets another mode by the name of its descriptor, and its other side doesn't",
    script: "itself modes",
    out: lines("a program's side: ok", "its mode: 600", "the other side: EPERM"),
    fails: {
      typescript: "only a descriptor changes the mode of a terminal",
      linux:
        "the sandbox of the tests has a `/dev/pts` of its own, and the other side belongs to its user",
    },
  },
  {
    name: "a program watches names in /proc like others",
    script: "itself watches",
    out: lines(
      "a directory: ok",
      "a file for a directory: ENOTDIR",
      "each has its own: 1",
      "the same again: 1",
      "nothing yet: EAGAIN",
      "stop: ok",
      "stop again: EINVAL",
      "which one ended: 1, 8000",
    ),
    fails: { typescript: "only root can watch what is computed" },
  },
]
const cases: readonly Case[] = first.concat(
  without,
  reopens,
  [
    {
      name: "other spellings lead to the same descriptor, but not below another folder",
      script: "reopen spellings",
      out: lines(
        "dev/fd/N: abcdef",
        "proc/self/fd/N: abcdef",
        "./dev//fd/./N: abcdef",
        "../dev/fd/N: abcdef",
        "work/../dev/fd/N: abcdef",
        "/proc/self/../self/fd/N: abcdef",
        "the same below /work: ENOENT",
        "and when it is there: ordinary",
      ),
    },
    {
      name: "`/dev/stdin` and its like are the descriptors 0, 1 and 2",
      script: "reopen standard",
      out: lines(
        "/dev/stdin: abcdef, the old one is at 2, closed: ENOENT",
        "/dev/stdout: abcdef, the old one is at 2, closed: ENOENT",
        "/dev/stderr: abcdef, the old one is at 2, closed: ENOENT",
      ),
    },
  ],
  redirects,
  [
    {
      name: "a read or write of nothing may name any address, and one of a byte may not",
      script: "nowhere",
      out: lines(
        "write nothing: 0",
        "read nothing: 0",
        "no pieces for readv: 0",
        "no pieces for writev: 0",
        "an empty piece between two others for writev: 2",
        "and for readv: 2",
        "it has read ab",
        "write one byte: EFAULT",
        "one piece for readv: EFAULT",
      ),
    },
    {
      name: "the links of pipes, sockets and events say what they are",
      script: "fd-links kinds",
      out: lines(
        "both ends of a pipe say its inode: 1 1",
        "and it is the same: 1",
        "both sockets say theirs: 1 1",
        "and it is another: 1",
        "eventfd: anon_inode:[eventfd]",
        "timerfd: anon_inode:[timerfd]",
        "signalfd: anon_inode:[signalfd]",
        "epoll: anon_inode:[eventpoll]",
      ),
      fails: {
        typescript: "they all say `pipe:[N]`, and the ends of a pipe have different inodes",
      },
    },
    {
      name: "the link of a file has the name that the file has now",
      script: "fd-links files",
      out: lines(
        "/dev/null: /dev/null",
        "/dev/zero: /dev/zero",
        "a file: /work/file",
        "a folder: /work/folder",
        "they lead there: 1 1",
        "the file with a new name: /work/moved",
        "an unlinked file ends with (deleted): 1",
      ),
    },
    {
      name: "the link of a file with several names has the one that it was opened by",
      script: "opened-names each",
      out: lines(
        "the first name: /work/a/one",
        "the second name: /work/b/two",
        "the second name once more: /work/b/two",
        "by the number of the process: /work/b/two",
        "by the link itself: /work/b/two",
        "after a third name: /work/b/two",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "it has that name however the file was opened",
      script: "opened-names ways",
      out: lines(
        "the first name: /work/a/one",
        "through a link: /work/b/two",
        "through the link of a folder: /work/b/two",
        "after stat: /work/b/two",
        "from a folder: /work/b/two",
        "only the name: /work/b/two",
        "the link itself: /work/a/link",
        "O_CREAT: /work/b/two",
        "O_CREAT through a link: /work/b/two",
        "O_TRUNC: /work/b/two",
        "a new file: /work/b/new",
        "a long file with O_TRUNC: /work/b/two",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "it follows that name when it is moved",
      script: "opened-names moved",
      out: lines(
        "another name in its folder: /work/b/new",
        "the other one stays: /work/a/one",
        "another folder: /work/a/new",
        "a folder with another name: /work/c/new",
        "a move to another name of the same file: /work/c/new",
        "which moves nothing: /work/c/one",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "it says when that name is gone, also while the file has another one",
      script: "opened-names gone",
      out: lines(
        "the name is gone: deleted",
        "the other one stays: /work/a/one",
        "the file has that name again: deleted",
        "for who opens it now: /work/b/two",
        "another file has its place: deleted",
        "and says so: /work/b/two",
        "no name is left: deleted",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "a file that is opened again through its descriptor has that name too",
      script: "opened-names again",
      out: lines(
        "through a descriptor: /work/b/two",
        "with O_CREAT: /work/b/two",
        "when the name is gone: deleted",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "a name that a file got after it was opened is not the one it was opened by",
      script: "opened-names one-name",
      out: lines("only a later name is left: deleted", "none is left: deleted"),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "a descriptor can give its file another name, and keeps its own",
      script: "opened-names link",
      out: lines(
        "a name for a descriptor: ok",
        "it: /work/b/two",
        "the new name: /work/a/new",
        "without following: EXDEV",
        "a name for a pipe: EXDEV",
        "after its own name is gone: ok",
        "it: deleted",
        "after all are gone: ENOENT",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "whoever gets a descriptor sees the name that it was opened by",
      script: "opened-names passed",
      out: lines(
        "the first name: /work/a/one",
        "dup: /work/b/two",
        "fork: /work/b/two",
        "a move by the child: /work/b/new",
        "exec: /work/b/new",
        "exited with 0",
      ),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "a descriptor that is on its way through a socket keeps its name",
      script: "opened-names sent",
      out: lines("moved on its way: /work/b/new", "removed on its way: deleted"),
      fails: { typescript: "files in messages aren't there yet" },
    },
    {
      name: "a program with two names is the one that was started",
      script:
        'cp "$(command -v opened-names)" one; ./one names; ./two program; ./one program; ./link program',
      out: lines("the program: /work/two", "the program: /work/one", "the program: /work/two"),
      fails: { typescript: OPENED_BY_ANY_NAME },
    },
    {
      name: "the link of a file in memory has its name",
      script: "fd-links in-memory",
      out: lines("memfd: /memfd:probe (deleted)", "a name that is no text stays as it is: 1"),
      fails: { typescript: "`memfd_create` is not there yet" },
    },
    {
      name: "the link of a terminal has its name in `/dev`",
      script: "fd-links terminals",
      out: lines("the terminal says its name: 1", "exited with 0", "the other side says ptmx: 1"),
    },
    {
      name: "the name of a terminal leads to it, and `/dev/tty` keeps its own name",
      script: "fd-links own-terminal",
      out: lines(
        "the name leads to the terminal: 1",
        "the own one: /dev/tty",
        "exited with 0",
        "the other side says ptmx: 1",
      ),
      fails: {
        typescript: "`stat` and `fstat` have different inodes, and `/dev/tty` says `/dev/pts/N`",
      },
    },
    {
      name: "`cwd` and `root` of a process",
      script: "fd-links process",
      out: lines("the current folder: /work", "the root: /", "after chdir: /tmp"),
    },
    {
      name: "`/dev/fd` and its like are links that lead to the descriptors",
      script: "fd-links names",
      out: lines(
        "/dev/fd: a link, which leads to a folder, as /proc/self/fd",
        "/dev/stdin: /proc/self/fd/0, leads there: 1",
        "/dev/stdout: /proc/self/fd/1, leads there: 1",
        "/dev/stderr: /proc/self/fd/2, leads there: 1",
        "access of /dev/stdout: ok",
        "access of /dev/null: ok",
        "/dev/fd/N: a link, leads there: 1, access ok, opens it: 1",
        "/proc/self/fd/N: a link, leads there: 1, access ok, opens it: 1",
        "a link to it: a link, leads there: 1, access ok, opens it: 1",
        "they say: /work/file",
      ),
    },
    {
      name: "the name of a descriptor that is open on a link leads to that link",
      script: "fd-links links",
      out: lines(
        `a link in a folder: ${ON_LINK}`,
        `the current folder: ${ON_LINK}`,
        `a pipe: ${ON_LINK}`,
      ),
    },
    {
      name: "nobody changes the mode or the size of a link by such a name, and its owner gives it times",
      script: "fd-links link-changes",
      out: lines(
        "a link in a folder: chmod ENOTSUP, times ok, now ok, truncate EINVAL",
        "the current folder: chmod ENOTSUP, times ok, now ok, truncate EINVAL",
        "a pipe: chmod ENOTSUP, times ok, now ok, truncate EINVAL",
      ),
      fails: {
        typescript:
          "nobody changes anything in `/proc`, also not the times of a link, and `truncate` says ELOOP",
      },
    },
    {
      name: "a handler may jump out of a read, which then has taken nothing",
      script: "jump-out",
      out: lines("exited with 0, the handler left: 1", "the next reads get ab"),
    },
    {
      name: "either end of a pipe can be sent many times",
      script: "rights again",
      out: lines(
        "the end for reading, bytes 20, then the end: 1",
        "the end for writing, bytes 20, then the end: 1",
      ),
      fails: { typescript: "a message can't carry pipe ends yet" },
    },
    {
      name: "an end that was sent on works when the processes before are gone",
      script: "rights forwarded",
      out: lines(
        "the one between exited with 0",
        "it gives z, then the end: 1",
        "the last one exited with 0",
      ),
      fails: { typescript: "a message can't carry pipe ends yet" },
    },
    {
      name: "how many descriptors are on their way is limited, for all sockets together",
      script: "rights quota",
      out: lines("sent more than 3 times: 1, then refused: 1", "after all were received: ok"),
      fails: { typescript: "a message can't carry pipe ends yet" },
    },
    {
      name: "`recvmsg` for all bytes ends with EINTR",
      script: "rights interrupted",
      out: lines("recvmsg with MSG_WAITALL that a signal ends: EINTR", "exited with 0"),
    },
    {
      name: "what a process wrote into shared memory stays when it ends",
      script: "mapped ends",
      out: lines(
        "while it runs: first",
        "exited with 0",
        "afterwards: later",
        "at the end of it: end..",
        "mapped again: later",
        "without its descriptor: Later",
      ),
      fails: { new: "shared mappings are missing" },
    },
    {
      name: "and when it starts another program",
      script: "mapped starts",
      out: lines(
        "while it runs: first",
        "exited with 0",
        "afterwards: later",
        "at the end of it: end..",
        "mapped again: later",
        "without its descriptor: Later",
      ),
      fails: { new: "shared mappings are missing" },
    },
    {
      name: "the same for a file of `shm_open`",
      script: "mapped named",
      out: lines(
        "while it runs: first",
        "exited with 0",
        "afterwards: later",
        "at the end of it: end..",
        "mapped again: later",
        "without its descriptor: Later",
      ),
      fails: { new: "shared mappings are missing" },
    },
    {
      name: "a file in memory that is sealed against growing keeps its size",
      script: "mapped cannot-grow",
      out: lines(
        "posix_fallocate inside: ok",
        "up to the end: ok",
        "over the end: EPERM",
        "behind the end: EPERM",
        "ftruncate to the same size: ok",
        "to a larger one: EPERM",
        "a write behind the end: EPERM",
        "the size is 6",
        "a smaller one is allowed: ok",
      ),
      fails: { typescript: "`memfd_create` is not there yet" },
    },
  ],
)
export default cases
