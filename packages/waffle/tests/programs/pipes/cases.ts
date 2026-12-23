/** Pipes between programs. */
import { lines, type ScriptCase } from "../case.ts"

const cases: readonly ScriptCase[] = [
  { name: "a reader that ends early", script: "seq 100000 | head -n 2", out: lines(1, 2) },
  {
    name: "a program made for a test",
    script: "pipe-ends | tail -n 1",
    out: lines("read at the end: 0"),
  },
  {
    name: "files and input that a case brings",
    files: { "names.txt": "b\na\n", hello: "#!/bin/sh\necho hello $1\n" },
    input: "c\n",
    script: "cat names.txt - | sort | tail -n 1; ./hello you; exit 4",
    out: lines("c", "hello you"),
    status: 4,
    fails: { today: "a command started by the host admits no scripts, only programs" },
  },
]
export default cases
