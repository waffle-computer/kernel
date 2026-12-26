/** The imports with places that aren't in the memory of the program. Only a WebAssembly program can ask so. */
import { lines, type ScriptCase } from "../case.ts"

const RESULTS = lines(
  "make, 1 byte too few for the number: EFAULT",
  "stat made: ENOENT",
  "empty, the same: EFAULT",
  "open, the same: EFAULT",
  "open, far outside: EFAULT",
  'data has "abcdef"',
  "no number was taken: 1",
  "stat, 63 of 64 bytes: EFAULT",
)
const PATHS = lines(
  "a name that ends with the memory: ok",
  "one byte more: EFAULT",
  "far outside: EFAULT",
  "nothing, behind the end: EFAULT",
  "nothing, at the end: ENOENT",
)
const TARGETS = lines(
  "a link to a text that ends too late: EFAULT",
  "lstat link: ENOENT",
  "a link to a text far outside: EFAULT",
  "lstat link: ENOENT",
)
const OUTPUTS = lines(
  "readlink, no place for the length: EFAULT",
  "#######",
  "readlink, no place for the text: EFAULT",
  "7",
)

const cases: readonly ScriptCase[] = [
  {
    name: "without a place for the answer nothing is made, emptied or opened",
    script: "bad-memory results",
    out: RESULTS,
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "a path has to be in the memory to its last byte",
    script: "bad-memory paths",
    out: PATHS,
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "the text of a new link has to be in the memory too",
    script: "bad-memory targets",
    out: TARGETS,
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "a refused look at a link leaves the memory alone",
    script: "bad-memory outputs",
    out: OUTPUTS,
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    // The first one grows. Its instance, which can't shrink, is kept for the next.
    name: "the memory ends where the program says, also when it had more before",
    script:
      "bad-memory leaves; bad-memory paths; bad-memory targets; bad-memory outputs; bad-memory results",
    out: lines("grown: 1") + PATHS + TARGETS + OUTPUTS + RESULTS,
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "a refused read leaves the memory and the offset alone",
    script: "bad-memory reads",
    out: lines(
      "read, no place for the length: EFAULT",
      "read, a list that isn't there: EFAULT",
      "#######, 7, at 0",
    ),
    fails: { linux: "these are the imports of WebAssembly" },
  },
  {
    name: "the last bytes of the memory are good, also when it has grown",
    script: "bad-memory grown",
    out: lines("open: ok", "the number works: 1", "grown: 1", "open: ok", "the number works: 1"),
    fails: { linux: "these are the imports of WebAssembly" },
  },
]
export default cases
