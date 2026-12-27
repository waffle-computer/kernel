import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "memory files: closing the last descriptor releases its seals and pages",
    script: "memory-ops reuse",
    out: lines("fresh rows and sealed long writes"),
    fails: { typescript: "memfd_create is missing" },
  },
  {
    name: "memory files: allocate holes in an ordinary file without moving its offset",
    script: "memory-ops allocate",
    out: lines("bytes, offset and rights"),
    fails: { typescript: "fd_allocate is missing" },
  },
  {
    name: "memory files: write seals allow resizing and allocation, size seals refuse changes",
    script: "memory-ops limits",
    out: lines("write and size seals"),
    fails: { typescript: "memfd_create is missing" },
  },
  {
    name: "memory files: execute bits and the seals they imply",
    script: "memory-ops executable",
    out: lines("execute bits and implied seals"),
    fails: { typescript: "memfd_create is missing" },
  },
  {
    name: "memory files: two callers add seals and grow the same files",
    script: "memory-ops concurrent",
    out: lines("both seals, whole sizes"),
    fails: { typescript: "memfd_create is missing" },
  },
]
export default cases
