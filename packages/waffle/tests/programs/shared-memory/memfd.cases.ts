/** Files in memory without a name (`memfd_create`). */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "memfd: names, short and long, and how they look in /proc",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd name; echo status $?",
    out: lines(
      "250 bytes: EINVAL",
      "249 bytes: ok",
      "link of 266 bytes",
      "link /memfd: (deleted)",
      "link /memfd:a/b c (deleted)",
      "link /memfd:a/b c (deleted)",
      "no name at all: EFAULT",
      "status 0",
    ),
  },
  {
    name: "memfd: its flags",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd flags; echo status $?",
    out: lines(
      "without a flag it stays after exec: 1",
      "with MFD_CLOEXEC it does not: 1",
      "open for reading and writing: 1",
      "an unknown flag: EINVAL",
      "status 0",
    ),
  },
  {
    name: "memfd: a new one is empty, and has no name",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd fresh; echo status $?",
    out: lines(
      "a regular file: 1, bytes: 0, names: 0",
      "position 0",
      "read at the end: 0",
      "after a write behind the end: .....end",
      "the same name is another file: 1, with 0 bytes",
      "status 0",
    ),
  },
  {
    name: "memfd: opened once more through /proc",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd again; echo status $?",
    out: lines(
      "a position of its own: 0",
      "read abc, and the first one stays at 6",
      "write to the one for reading: EBADF",
      "without the first one: def",
      "emptied for both: 0",
      "status 0",
    ),
  },
  {
    name: "memfd: a child has the same one",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd inherited; echo status $?",
    out: lines(
      "one position for both: 12",
      "one file for both: parent child",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "memfd: the next program has it, unless MFD_CLOEXEC",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd executed; echo status $?",
    out: lines("the one that stays: here", "the one with MFD_CLOEXEC: EBADF", "status 0"),
  },
  {
    name: "memfd: three hundred at once",
    fails: { typescript: "memfd_create is missing" },
    script: "memfd many; echo status $?",
    out: lines("300 at the same time, 0 of them wrong", "status 0"),
  },
]
export default cases
