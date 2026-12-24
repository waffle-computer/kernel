/** The folder in which a program starts: before `main`, whatever PWD says, and after somebody renamed it. */
import { type Case, lines } from "../case.ts"

const FOLDER = "/work/深"
const MOVED = "/work/moved"
const NONE = "-"
const FORGED = "/tmp/forged"

const seen = (when: string, folder: string): string =>
  `${when}: ${folder}, reads the right one, renames 1`
const begins = (folder: string, pwd: string): readonly string[] => [
  seen("before main", folder),
  seen("in main", folder),
  `PWD: ${pwd === NONE ? "none" : pwd}`,
]

const STARTS = [
  { how: "spawn", starts: "a spawned program", end: ["status 0"] },
  { how: "exec", starts: "the next program of a process", end: [] },
] as const
const FIRSTS = [
  { first: "look", call: "asks where it is" },
  { first: "chdir", call: "goes to ." },
  { first: "open", call: "opens a file by a short name" },
] as const
const PWDS = [
  { pwd: NONE, says: "without PWD" },
  { pwd: FORGED, says: "with a PWD that is wrong" },
] as const

const starts: readonly Case[] = STARTS.flatMap(({ how, starts, end }) =>
  FIRSTS.flatMap(({ first, call }) =>
    PWDS.map(({ pwd, says }) => ({
      name: `${starts} is in its folder when it first ${call}, ${says}`,
      script: `start ${how} ${FOLDER} ${pwd} ${first}`,
      out: lines(...begins(FOLDER, pwd), ...end),
    })),
  ),
)

const cases: readonly Case[] = starts.concat([
  {
    name: "a program renames its own folder, and is still in it",
    script: `start exec ${FOLDER} ${NONE} look ${NONE} ${MOVED}`,
    out: lines(...begins(FOLDER, NONE), seen("moved", MOVED)),
  },
  {
    name: "a program starts in a folder that was renamed before",
    script: `start spawn ${FOLDER} ${NONE} look ${MOVED}`,
    out: lines(...begins(MOVED, NONE), "status 0"),
  },
])
export default cases
