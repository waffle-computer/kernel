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
    fails: { new: "statfs always answers with the same numbers" },
    limitMs: 120_000,
  },
  {
    name: "a file opened with O_SYNC",
    script: "sync-flags",
    out: lines("O_SYNC: wrote 5 and 1, read 5 Saved, the flag is kept 1"),
    fails: { new: "O_SYNC does nothing yet" },
  },
  {
    name: "a file opened with O_DSYNC",
    script: "sync-flags data",
    out: lines("O_DSYNC: wrote 5 and 1, read 5 Saved, the flag is kept 1"),
    fails: { new: "O_DSYNC does nothing yet" },
  },
]
export default cases
