/** Memory with a name (`shm_open`), which is a file in `/dev/shm`. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "shm_open: its flags",
    fails: { typescript: "/dev/shm is missing" },
    script: "named flags; echo status $?",
    out: lines(
      "one that is not there: ENOENT",
      "closes at exec: 1",
      "a new one where one is: EEXIST",
      "that one or a new one: ok",
      "the name without a slash: ok",
      "emptied: ok, 0 bytes",
      "make it longer through one for reading: EINVAL",
      "status 0",
    ),
  },
  {
    name: "shm_open: names",
    fails: { typescript: "/dev/shm is missing" },
    script: "named names; echo status $?",
    out: lines(
      "256 bytes: ENAMETOOLONG",
      "255 bytes: ok",
      "only a slash: EINVAL",
      "a slash inside: EINVAL",
      "unlink one that is not there: ENOENT",
      "status 0",
    ),
  },
  {
    name: "shm_open: a new one with the name of one that is still mapped",
    fails: { new: "shared mappings are missing" },
    script: "named removed; echo status $?",
    out: lines(
      "the name is gone: ENOENT",
      "a new one is empty: ...",
      "and the old one still there: old, old",
      "status 0",
    ),
  },
  {
    name: "shm_open: permissions",
    fails: { typescript: "/dev/shm is missing" },
    script: "named may; echo status $?",
    out: lines(
      "mode 644, mine: 1",
      "for writing without permission: EACCES",
      "for reading: ok",
      "status 0",
    ),
  },
]
export default cases
