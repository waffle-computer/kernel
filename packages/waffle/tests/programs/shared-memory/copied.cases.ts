/** `fork_call` of a program that has files mapped, by itself and through the C library. On Linux the same program forks. */
import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const ONE = [
  "the child finds what its parent stored last, and 2 of its own",
  "the parent finds what the child stored, and 1 of its own",
]
const NONE_MISSES = "0 children of two threads miss what their parent has stored"
const copied: Case = {
  name: "a child that begins in a function shares the mapped file, and nothing else",
  script: "copied; echo status $?",
  out: lines(...ONE, ...ONE, "and the thread beside it goes on", NONE_MISSES, "status 0"),
}

const byLibc: Case = {
  name: "a child of the C library's __waffle_fork_call shares one mapped file, and has the private one for itself",
  script: "copied-by-libc; echo status $?",
  out: lines(
    "at first: first, first",
    "the child finds: parent, parent",
    "the parent finds: child, parent",
    "in the files: child, first",
    "status 0",
  ),
}

export default [copied, byLibc].map(mapsFiles)
