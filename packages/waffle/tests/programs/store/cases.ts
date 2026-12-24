/** What programs hear about the disk that their files are on. */
import { lines, type ScriptCase } from "../case.ts"

const cases: readonly ScriptCase[] = [
  {
    name: "a file takes room on the disk, and gives it back",
    script: "free-space",
    out: lines(
      "the numbers fit each other: 1",
      "a file takes room: 1",
      "an open file is on the same disk: 1",
      "a deleted one gives it back: 1",
    ),
    limitMs: 120_000,
  },
  {
    name: "a file opened with O_SYNC",
    script: "sync-flags",
    out: lines("O_SYNC: wrote 5 and 1, read 5 Saved, the flag is kept 1"),
  },
  {
    name: "a file opened with O_DSYNC",
    script: "sync-flags data",
    out: lines("O_DSYNC: wrote 5 and 1, read 5 Saved, the flag is kept 1"),
  },
  {
    name: "O_SYNC stays on a file, and no signal ends its writes",
    script: "$(command -v sync-rules)",
    out: lines(
      "append is set 1 and gone 1, sync stays 1 1",
      "100 of 100 writes are whole, the file has 500000 bytes",
      "a write of nothing: 0",
      "spawn works, the child has the flag 1",
    ),
  },
]
export default cases
