/** What the speed check measures. A new row is an entry here. */
import type { Guest } from "../runner/guests.ts"

export const Stage = {
  /** From the address of the page to the prompt of its first shell. */
  Start: "start",
  /** The next commands of the same page, whose code the browser has not compiled well yet. */
  New: "new",
  /** After some hundred commands. */
  Warm: "warm",
} as const
export type Stage = (typeof Stage)[keyof typeof Stage]

export interface Row {
  readonly name: string
  readonly stage: Stage
  /** How often `body` runs for one measurement. The time counts for one turn. */
  readonly turns: number
  /** Today's kernel is so much slower in most rows that it gets fewer turns. */
  readonly turnsToday: number
  /** What a shell does in each turn, with `$i` as the number of the turn, or a script for all turns. It prints nothing. */
  readonly body: string | ((turns: number) => string)
  /** Not measured. It makes on each page what the row needs. */
  readonly setup?: string
  /** Not measured. It removes what the row has made, so that it can run again. */
  readonly after?: string
}
/** Prints the number of turns, so that a script which stops early is noticed. */
export function scriptOf({ body }: Pick<Row, "body">, turns: number): string {
  return typeof body === "string" ? loop(turns, body) : body(turns)
}
const loop = (turns: number, body: string): string =>
  `i=0; while [ $i -lt ${turns} ]; do ${body}; i=$((i+1)); done; echo $i`

const FILES = 200
const FOLDERS = 10
const TREE = "/tmp/tree"
const REPOSITORY = "/tmp/repository"
const COPY = "/tmp/copy"
const FILE = `${TREE}/0/0`
/** 200 files of about 2 KB in ten folders. One line of each tells it from the others. */
const makeTree = (root: string): string => {
  const line = "some text that a file could have, with a few words more"
  const text = `t="${line}"; t="$t\n$t\n$t"; t="$t\n$t\n$t"; t="$t\n$t\n$t"`
  const file = `echo "number $i\n$t" >${root}/$((i%${FOLDERS}))/$i`
  const folders = Array.from({ length: FOLDERS }, (_, at) => `${root}/${at}`).join(" ")
  const made = `${loop(FILES, file)} >/dev/null; grep -r "words more" ${root} | wc -l | grep -qx ${FILES * 27}`
  return `[ -d ${root} ] || { ${text}; mkdir -p ${folders}; ${made}; }`
}
const WRITTEN = "/tmp/written"
/** Four programs that write files of their own, each so many times. It prints the turns of one when all of them are over. */
const atOnce = (turns: number, kib: number): string => {
  const others = [1, 2, 3].map(
    (n) => `file-calls write ${turns} ${WRITTEN}${n} ${kib} >/dev/null &`,
  )
  return `${others.join(" ")} file-calls write ${turns} ${WRITTEN} ${kib}; wait`
}
const COMMIT = `git init -q --template= . && git add . && git -c user.name=a -c user.email=a@example.com commit -q -m all`

/** In the order in which a page runs them. */
export const ROWS: readonly Row[] = [
  { name: "first prompt", stage: Stage.Start, turns: 1, turnsToday: 1, body: ":" },
  {
    name: "first pipeline",
    stage: Stage.New,
    turns: 1,
    turnsToday: 1,
    body: "echo hello | cat | cat | wc -c >/dev/null",
  },
  {
    name: "clear, new page",
    stage: Stage.New,
    turns: 160,
    turnsToday: 10,
    body: "clear >/dev/null",
  },
  {
    name: "cat, new page",
    stage: Stage.New,
    turns: 160,
    turnsToday: 10,
    body: "/usr/bin/cat /dev/null",
  },
  { name: "clear", stage: Stage.Warm, turns: 500, turnsToday: 10, body: "clear >/dev/null" },
  {
    name: "pipeline of four",
    stage: Stage.Warm,
    turns: 60,
    turnsToday: 4,
    body: "echo hello | cat | cat | wc -c >/dev/null",
  },
  {
    name: "pipe round trip",
    stage: Stage.Warm,
    turns: 10_000,
    turnsToday: 1000,
    body: (turns) => `pipe-turns ${turns}`,
  },
  { name: "fork in a shell", stage: Stage.Warm, turns: 200, turnsToday: 4, body: "(:)" },
  {
    name: `cp -r, ${FILES} files`,
    stage: Stage.Warm,
    turns: 8,
    turnsToday: 1,
    setup: makeTree(TREE),
    body: `cp -r ${TREE} ${COPY}$i`,
    after: `rm -r ${COPY}*`,
  },
  {
    name: `grep -r, ${FILES} files`,
    stage: Stage.Warm,
    turns: 20,
    turnsToday: 1,
    setup: makeTree(TREE),
    body: `grep -r "number 7" ${TREE} >/dev/null`,
  },
  {
    name: "stat",
    stage: Stage.Warm,
    turns: 200_000,
    turnsToday: 1000,
    setup: makeTree(TREE),
    body: (turns) => `file-calls stat ${turns} ${FILE}`,
  },
  {
    name: "open and close",
    stage: Stage.Warm,
    turns: 100_000,
    turnsToday: 1000,
    setup: makeTree(TREE),
    body: (turns) => `file-calls open ${turns} ${FILE}`,
  },
  {
    name: "small read",
    stage: Stage.Warm,
    turns: 200_000,
    turnsToday: 10_000,
    setup: makeTree(TREE),
    body: (turns) => `file-calls read ${turns} ${FILE}`,
  },
  {
    name: "write 64 KiB",
    stage: Stage.Warm,
    turns: 4000,
    turnsToday: 100,
    body: (turns) => `file-calls write ${turns} ${WRITTEN} 64`,
    after: `rm ${WRITTEN}`,
  },
  {
    name: "write 1 MiB",
    stage: Stage.Warm,
    turns: 400,
    turnsToday: 10,
    body: (turns) => `file-calls write ${turns} ${WRITTEN} 1024`,
    after: `rm ${WRITTEN}`,
  },
  {
    name: "write 64 KiB, four at once",
    stage: Stage.Warm,
    turns: 2000,
    turnsToday: 100,
    body: (turns) => atOnce(turns, 64),
    after: `rm ${WRITTEN}*`,
  },
  {
    name: "write 1 MiB, four at once",
    stage: Stage.Warm,
    turns: 200,
    turnsToday: 10,
    body: (turns) => atOnce(turns, 1024),
    after: `rm ${WRITTEN}*`,
  },
  {
    name: `git status, ${FILES} files`,
    stage: Stage.Warm,
    turns: 10,
    turnsToday: 1,
    setup: `[ -d ${REPOSITORY} ] || { ${makeTree(REPOSITORY)}; cd ${REPOSITORY} && ${COMMIT}; }`,
    body: `git -C ${REPOSITORY} status --short`,
  },
  { name: "shell loop", stage: Stage.Warm, turns: 50_000, turnsToday: 50_000, body: ":" },
]
export const WARMING = { times: 12, turns: 100, turnsToday: 2, body: "clear >/dev/null" } as const

export const GUESTS: readonly Guest[] = [
  { name: "pipe-turns", source: `${import.meta.dir}/pipe-turns.c` },
  { name: "file-calls", source: `${import.meta.dir}/file-calls.c` },
]
/** A page starts with only these programs, so that its start is the kernel's and not theirs. */
export const PROGRAMS: ReadonlySet<string> = new Set(
  "dash clear cat wc cp rm mkdir grep git file-calls pipe-turns".split(" "),
)
