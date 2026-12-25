/** The names, numbers and modes of terminals. The programs beside this say what they do, and what they print is what Linux prints. */
import { type Case, lines } from "../case.ts"

const MODES = "chmod and fchmod don't work on terminals, and their mode decides nothing"
const NAMES = "the name of a terminal stays while a program has it open, though its master has gone"

const cases: readonly Case[] = [
  {
    name: "/dev/tty without a terminal",
    script: "opening no-terminal; echo status $?",
    out: lines("open ENXIO, stat ok, a device 1, 5:0", "exited with 0", "status 0"),
  },
  {
    name: "/dev/tty is the terminal of the session",
    script: "opening dev-tty; echo status $?",
    out: lines("open ok, isatty 1", '"out", "in\\n"', "tcgetpgrp 1", "status 0"),
  },
  {
    name: "/dev/tty has a number of its own, also for its descriptor",
    script: "opening dev-tty-number; echo status $?",
    out: lines("path and descriptor agree: 1, 5:0", "status 0"),
    fails: { new: "a descriptor of /dev/tty says the numbers of the terminal behind it" },
  },
  {
    name: "a new terminal is locked until its maker unlocks it",
    script: "opening locked; echo status $?",
    out: lines(
      "locked 1, open EIO, TIOCGPTPEER EIO",
      "locked 0, open ok",
      "asked of the other end: TIOCGPTN ENOTTY, TIOCSPTLCK ENOTTY",
      "status 0",
    ),
  },
  {
    name: "the ways to name a terminal",
    script: "opening names; echo status $?",
    out: lines(
      "a link ok, O_NOFOLLOW ELOOP",
      "from its directory ok",
      "O_CREAT ok, with O_EXCL EEXIST, O_TRUNC ok",
      "O_DIRECTORY ENOTDIR, with a slash ENOTDIR, something in it ENOTDIR",
      "a number that isn't there ENOENT, no number ENOENT",
      "status 0",
    ),
  },
  {
    name: "ttyname gives the name of a terminal",
    script: "opening ttyname; echo status $?",
    out: lines("its name", "status 0"),
    fails: { new: "ttyname finds no terminal" },
  },
  {
    name: "TIOCGPTPEER opens the other end as it is asked",
    script: "opening peers; echo status $?",
    out: lines(
      "TIOCGPTPEER O_RDONLY: ok, flags as asked 1, write EBADF",
      "TIOCGPTPEER O_WRONLY: ok, flags as asked 1, write ok",
      "TIOCGPTPEER O_RDWR: ok, flags as asked 1, write ok",
      "status 0",
    ),
    fails: { new: "TIOCGPTPEER opens every end to read and to write" },
  },
  {
    name: "a terminal opened to read or to write only",
    script: "opening directions; echo status $?",
    out: lines(
      'O_RDONLY: write EBADF, read "line\\n"',
      "O_WRONLY: read EBADF, write ok",
      "O_APPEND 1, O_NONBLOCK 1, taken away, the copy has them: 0 0",
      "lseek ESPIPE",
      "status 0",
    ),
  },
  {
    name: "a terminal can't be opened by its name when its master has gone",
    script: "opening gone; echo status $?",
    out: lines(
      "locked again: open EIO, without its master ENOENT, with nobody at all ENOENT",
      "status 0",
    ),
  },
  {
    name: "a terminal is listed while its master is open",
    script: "opening listed; echo status $?",
    out: lines(
      "listed 1, a device 1, 136 1, path and descriptor agree 1",
      "without its master: listed 0, stat ENOENT",
      "status 0",
    ),
    fails: { new: NAMES },
  },
  {
    name: "the number of a terminal is free again when both ends have gone",
    script: "many numbers; echo status $?",
    out: lines(
      "three numbers: 1",
      "without its master: open ENOENT",
      "while somebody has it open its number is taken: 1",
      "then it is free: 1",
      "status 0",
    ),
  },
  {
    name: "many terminals at once",
    script: "many too-many; echo status $?",
    out: lines(
      "at least 20: 1, all of them work: 1, one too many: ENOSPC",
      "after one is given back: ok",
      "status 0",
    ),
  },
  {
    name: "the owner and mode of a new terminal",
    script: "modes new; echo status $?",
    out: lines("0620, mine 1, its number is in its name 1", "status 0"),
  },
  {
    name: "a new terminal belongs to the group tty",
    script: "modes group; echo status $?",
    out: lines("group 5", "status 0"),
    fails: { linux: "the folder of terminals in the sandbox has another group" },
  },
  {
    name: "/dev/ptmx and /dev/tty belong to the group tty",
    script: "modes device-groups; echo status $?",
    out: lines("/dev/ptmx: group 5", "/dev/tty: group 5", "status 0"),
    fails: {
      linux: "the devices in the sandbox have other groups",
    },
  },
  {
    name: "chmod of a terminal by path and by descriptor",
    script: "modes changed; echo status $?",
    out: lines(
      "chmod 600 ok: 0600 by its path, 0600 by its descriptor",
      "fchmod 640 ok: 0640 by its path, 0640 by its descriptor",
      "another open sees 0640",
      "with the bits of a file ok: 0622 by its path, 0622 by its descriptor",
      "status 0",
    ),
    fails: { new: MODES },
  },
  {
    name: "the mode of a terminal decides who can open it",
    script: "modes closed; echo status $?",
    out: lines(
      "0000: open EACCES, write to the open one ok",
      "0400: open to read ok, to write EACCES",
      "0200: open to read EACCES, to write ok",
      "status 0",
    ),
    fails: { new: MODES },
  },
  {
    name: "the mode of /dev/tty can't be changed by a user",
    script: "modes dev-tty; echo status $?",
    out: lines("/dev/tty: chmod refused 1, fchmod refused 1, 0666", "status 0"),
  },
  {
    name: "/dev/pts/ptmx is for root alone",
    script: "modes inner-ptmx; echo status $?",
    out: lines("0000, open EACCES", "status 0"),
    fails: {
      linux: "the folder of terminals in the sandbox lets everybody in",
    },
  },
  {
    name: "a second thread uses the terminal of the first",
    script: "thread-shares uses; echo status $?",
    out: lines(
      'isatty 1, poll in, read "in\\n"',
      'write ok, "out\\r\\n"',
      "size ok",
      "the first thread sees 33 rows, 44 columns, lines 0",
      "status 0",
    ),
  },
  {
    name: "/dev/tty is the same for all threads",
    script: "thread-shares dev-tty; echo status $?",
    out: lines("in a thread: ok, the same 1, write ok", '"x", still open: ok', "status 0"),
  },
  {
    name: "a thread moves its whole process to a new group or session",
    script: "thread-shares moves; echo status $?",
    out: lines(
      "setpgid ok, 1",
      "the first thread: 1",
      "setsid ok, the first thread is in it",
      "exited with 0",
      "status 0",
    ),
  },
]
export default cases
