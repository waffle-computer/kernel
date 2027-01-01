/**
 * What calls say to arguments that can't be right, to none at all, and to the largest that there are. Every line is what
 * Linux prints, unless a note says otherwise.
 */
import { MAX_STRINGS } from "../../../kernel/abi/exec-request.ts"
import {
  developmentSysroot,
  pinnedSysrootIdentity,
  SYSROOT_SOURCE,
  type SysrootIdentity,
} from "../../../scripts/fixture-sysroot.ts"
import { type Case, lines } from "../case.ts"

const TARGET = "wasm32-wasip1"
/**
 * The archive of waffle-v0.4.35, the last C library that has a number of its own for `_SC_ARG_MAX`. Any other has to say the
 * kernel's, from `kernel/abi/generated/waffle_limits.h`, also one that was built here. Once the pin has moved on, this and
 * `argMaxNote` can go.
 */
export const LAST_WITH_ITS_OWN_LIMIT =
  "93c67f7cb685d8abd744d9d2cbb5f0babce47dac6e34130982ffcf4eecf6a759"
/** Why `sysconf` of this library is known to be wrong, if it is. */
export function argMaxNote(library: SysrootIdentity): Case["fails"] {
  const isLast =
    library.source === SYSROOT_SOURCE.release && library.sha256 === LAST_WITH_ITS_OWN_LIMIT
  return isLast ? { new: "the C library says 131072 and doesn't know the kernel's limit" } : {}
}
/** The library of the programs here, as the runner chooses it. */
const linked = developmentSysroot(TARGET)?.identity ?? pinnedSysrootIdentity(TARGET)

const cases: readonly Case[] = [
  {
    // The three answers: one call for one piece, one for two empty pieces, and one for none.
    name: "to read or write nothing never waits, and is refused where more would be",
    script: "nothing",
    out: lines(
      "closed: read EBADF EBADF EBADF, write EBADF EBADF EBADF",
      "negative: read EBADF EBADF EBADF, write EBADF EBADF EBADF",
      "an empty pipe: read 0 0 0, write EBADF EBADF EBADF",
      "its other end: read EBADF EBADF EBADF, write 0 0 0",
      "a socket: read 0 0 0, write 0 0 0",
      "a folder: read EISDIR 0 0, write EBADF EBADF EBADF",
      "only for writing: read EBADF EBADF EBADF, write 0 0 0",
      "only for reading: read 0 0 0, write EBADF EBADF EBADF",
      "for both: read 0 0 0, write 0 0 0",
    ),
  },
  {
    // As before, but every call reaches the system. The two answers: one call without any piece, and one with two empty ones.
    name: "the system itself looks at the descriptor of a call that moves nothing",
    script: "raw pieces",
    out: lines(
      "closed: read EBADF EBADF, write EBADF EBADF",
      "negative: read EBADF EBADF, write EBADF EBADF",
      "an empty pipe: read 0 0, write EBADF EBADF",
      "the other end of a full one: read EBADF EBADF, write 0 0",
      "a folder: read 0 0, write EBADF EBADF",
      "only its path: read EBADF EBADF, write EBADF EBADF",
      "only for writing: read EBADF EBADF, write 0 0",
      "only for reading: read 0 0, write EBADF EBADF",
      "a full device: read EBADF EBADF, write 0 0",
    ),
  },
  {
    name: "a limit keeps all of its 64 bits, also in a child and in the next program",
    script: "limits",
    out: lines(
      "fffffffffffffffe fffffffffffffffe is ok",
      "now: fffffffffffffffe fffffffffffffffe",
      "7fffffffffffffff 7fffffffffffffff is ok",
      "now: 7fffffffffffffff 7fffffffffffffff",
      "20000000000001 20000000000001 is ok",
      "now: 20000000000001 20000000000001",
      "5 20000000000002 is EPERM",
      "now: 20000000000001 20000000000001",
      "20000000000002 20000000000001 is EINVAL",
      "now: 20000000000001 20000000000001",
      "0 20000000000001 is ok",
      "now: 0 20000000000001",
      "a child: 0 20000000000001",
      "another program: 0 20000000000001",
    ),
  },
  {
    name: "a new program gets the longest lists whole, and one byte more is E2BIG",
    script: "lists",
    out: lines(
      "an argument of the most bytes, execve: whole",
      "an argument of the most bytes, posix_spawn: whole",
      "an entry of the most bytes, execve: whole",
      "an entry of the most bytes, posix_spawn: whole",
      "an argument of one more, execve: E2BIG",
      "an argument of one more, posix_spawn: E2BIG",
      "an entry of one more, execve: E2BIG",
      "an entry of one more, posix_spawn: E2BIG",
      "long strings of the most bytes, execve: whole",
      "long strings of the most bytes, posix_spawn: whole",
      "long strings of one more, execve: E2BIG",
      "long strings of one more, posix_spawn: E2BIG",
      "short strings of the most bytes, execve: whole",
      "short strings of the most bytes, posix_spawn: whole",
      "short strings of one more, execve: E2BIG",
      "short strings of one more, posix_spawn: E2BIG",
    ),
  },
  {
    name: "sysconf says how much the kernel takes for a new program",
    script: "lists reported",
    out: lines(MAX_STRINGS),
    fails: argMaxNote(linked),
  },
  {
    name: "a sleep is refused when its time or its clock doesn't exist",
    script: "raw naps",
    out: lines(
      "no time: ok",
      "the most nanoseconds that a time has, long ago: ok",
      "a nanosecond more: EINVAL",
      "nanoseconds below 0: EINVAL",
      "seconds below 0: EINVAL",
      "until seconds below 0: EINVAL",
      "a clock that nobody knows: EINVAL",
      "the clock of a thread: ENOTSUP",
    ),
  },
  {
    name: "a process may ask for its own limits, and nobody has a number that no process has",
    script: "raw others",
    out: lines(
      "itself: ok",
      "itself by its number: ok",
      "a number below 0: ESRCH",
      "a process that has gone: ESRCH",
      "that and an unknown limit: ESRCH",
      "an unknown limit: EINVAL",
    ),
  },
  {
    name: "a file's time is given, or the present one, or stays, but not two of these",
    script: "raw times",
    out: lines(
      "given and present read time: EINVAL, by its path EINVAL, read at another time, changed at another time",
      "given and present change time: EINVAL, by its path EINVAL, read at another time, changed at another time",
      "an unknown flag: EINVAL, by its path EINVAL, read at another time, changed at another time",
      "neither time: ok, by its path ok, read at another time, changed at another time",
      "one given, one present: ok, by its path ok, read at 7, changed at another time",
      "both given: ok, by its path ok, read at 7, changed at 8",
    ),
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "a program may ask for the limits of another one of its user",
    script: "raw parent",
    out: "a parent: ok\n",
  },
  {
    name: "the system is stricter than Linux about a sleep's flags and the limits of the first process",
    script: "raw differs",
    out: lines("an unknown flag: EINVAL", "the limits of the first process: EPERM"),
    fails: {
      linux: "Linux passes over such a flag, and a user may ask for the limits of all own programs",
    },
  },
]
export default cases
