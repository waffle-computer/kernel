/** Seals of memory files. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "seals: neither shorter nor longer",
    fails: { typescript: "memfd_create is missing" },
    script: "seals size; echo status $?",
    out: lines(
      "no shorter: EPERM",
      "as long: ok",
      "longer: ok",
      "no longer: EPERM",
      "as long: ok",
      "shorter: ok",
      "a write inside: ok",
      "a write across the end: EPERM",
      "a write behind it: EPERM",
      "two pieces inside: ok",
      "status 0",
    ),
  },
  {
    name: "seals: F_SEAL_WRITE",
    script: "seals write; echo status $?",
    out: lines(
      "write: EPERM, pwrite: EPERM",
      "shorter: ok",
      "longer: ok",
      "shared, for writing: EPERM",
      "shared, for reading: ok",
      "private, for writing: ok",
      "status 0",
    ),
  },
  {
    name: "seals: F_SEAL_FUTURE_WRITE",
    script: "seals future; echo status $?",
    out: lines(
      "write: EPERM, pwrite: EPERM",
      "shorter: ok",
      "longer: ok",
      "shared, for writing: EPERM",
      "shared, for reading: ok",
      "private, for writing: ok",
      "status 0",
    ),
  },
  {
    name: "seals: F_SEAL_FUTURE_WRITE spares a mapping that is there",
    script: "seals keeps; echo status $?",
    out: lines(
      "beside a mapping: ok",
      "through the old mapping: still",
      "write: EPERM",
      "a new mapping: EPERM",
      "status 0",
    ),
  },
  {
    name: "seals: who may add one, and the last one",
    fails: { typescript: "memfd_create is missing" },
    script: "seals rules; echo status $?",
    out: lines(
      "add through one for reading: EPERM",
      "add through another for writing: ok",
      "all of them have both: 111",
      "one that nobody knows: EINVAL",
      "none: ok",
      "the last one: ok",
      "one more: EPERM, the same: EPERM, none: EPERM",
      "status 0",
    ),
  },
  {
    name: "seals: files that take none",
    fails: { typescript: "memfd_create is missing" },
    script: "seals elsewhere; echo status $?",
    out: lines(
      "a file in /dev/shm: 1, EPERM",
      "a file in a folder: 1",
      "a pipe: EINVAL",
      "status 0",
    ),
  },
  {
    name: "seals: F_SEAL_WRITE beside a mapping",
    script: "seals busy; echo status $?",
    out: lines(
      "beside a mapping for writing: EBUSY",
      "together with another: EBUSY",
      "neither is there: 1",
      "others are possible: ok",
      "beside a private one: ok",
      "status 0",
    ),
  },
  {
    name: "seals: another process has it mapped, and unmaps it",
    script: "seals unmaps; echo status $?",
    out: lines(
      "while another process has it: EBUSY",
      "afterwards: ok",
      "what it wrote: h",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "seals: another process has it mapped, and exits",
    script: "seals exits; echo status $?",
    out: lines(
      "while another process has it: EBUSY",
      "child: status 0",
      "afterwards: ok",
      "what it wrote: h",
      "status 0",
    ),
  },
  {
    name: "seals: another process has it mapped, and is killed",
    script: "seals killed; echo status $?",
    out: lines(
      "while another process has it: EBUSY",
      "child: signal 9",
      "afterwards: ok",
      "what it wrote: h",
      "status 0",
    ),
  },
  {
    name: "seals: another process has it mapped, and runs another program",
    script: "seals exec; echo status $?",
    out: lines(
      "while another process has it: EBUSY",
      "afterwards: ok",
      "what it wrote: h",
      "child: status 0",
      "status 0",
    ),
  },
]
export default cases.map((one) => one.fails ? one : { ...one, fails: { new: "shared mappings are missing" } })
