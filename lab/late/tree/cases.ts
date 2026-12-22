/** What programs do with a tree that does not fit into the tables, and what has to come out. The same under Bun and in a browser. */
import type { Result } from "../../combined/driver.ts"
import { contentsOf, type Plan } from "./plan.ts"

export interface Shell { sh(script: string): Promise<Result> }
/** What `busy` prints about the second program: its longest calls in ms, and how many took longer than so many. */
export type Waits = Readonly<Record<string, number>>
export interface Outcome { readonly name: string; readonly ms: number; readonly wrong: readonly string[]; readonly second?: Waits }
export interface Step {
  readonly name: string
  readonly script: string
  /** What is wrong with its output. */
  judge(result: Result, plan: Plan): string[]
}

const TOP = "/big"
const MOST_SHOWN = 300
const SHELL = { out: "", err: "", status: 0 }
const shown = (text: string): string => (text.length > MOST_SHOWN ? `${text.slice(0, MOST_SHOWN)}… ${text.length} characters` : text)
/** Exactly this output, no complaint and status 0. */
function exactly(expected: string): Step["judge"] {
  return (result) => {
    const { out, err, status } = { ...SHELL, ...result }
    if (out === expected && err === "" && status === 0) return []
    return [`${JSON.stringify(shown(out))}, ${JSON.stringify(shown(err))}, status ${status}, expected ${JSON.stringify(shown(expected))}`]
  }
}
function sameLines(got: readonly string[], expected: readonly string[]): string[] {
  const wanted = new Set(expected)
  const seen = new Set(got)
  const missing = expected.filter((line) => !seen.has(line))
  const more = got.filter((line) => !wanted.has(line))
  const twice = got.length - seen.size
  return [missing.length > 0 && `${missing.length} missing, as ${missing[0]}`, more.length > 0 && `${more.length} too many, as ${more[0]}`, twice > 0 && `${twice} twice`].filter((line) => line !== false)
}
const linesOf = (text: string): string[] => text.split("\n").slice(0, -1)
const noise = ({ err, status }: Result): string[] => (err === "" && status === 0 ? [] : [`status ${status}, ${JSON.stringify(shown(err))}`])

/** Every path of the plan below `within`. */
function pathsIn({ directories, files, links }: Plan, within = ""): string[] {
  return directories.concat(files.map(([path]) => path), links.map(([path]) => path)).filter((path) => path.startsWith(within))
}

interface Listed { readonly kind: string; readonly size: string; readonly name: string }
/** `ls -lRA` as lines of "path kind size", where the size is only of files. */
function listed(out: string): string[] {
  const found: string[] = []
  let directory = ""
  for (const line of linesOf(out)) {
    if (line === "" || line.startsWith("total ")) continue
    const entry = /^([-dl])[-rwxs]{9} +\d+ +\S+ +\S+ +(\d+) +\S+ +\S+ +\S+ (.*)$/.exec(line)
    if (!entry) {
      directory = line.slice(0, -1)
      continue
    }
    const { kind, size, name }: Listed = { kind: entry[1]!, size: entry[2]!, name: entry[3]! }
    found.push(kind === "-" ? `${directory}/${name} ${size}` : `${directory}/${name}${kind === "d" ? "/" : ""}`)
  }
  return found
}
function expectedList({ directories, files, links }: Plan): string[] {
  const below = directories.filter((path) => path.includes("/")).map((path) => `${path}/`)
  return below.concat(files.map(([path, size]) => `${path} ${size}`), links.map(([path, target]) => `${path} -> ${target}`))
}

const PART = "app/node_modules/.bun/@types+node@26.6.3"
const CHANGED = "app/node_modules/.bun/@types+node@26.6.3/node_modules/@types/node/package.json"
export const STEPS: readonly Step[] = [
  { name: "find", script: `cd ${TOP}; find app tool`, judge: (result, plan) => noise(result).concat(sameLines(linesOf(result.out), pathsIn(plan))) },
  { name: "ls -lRA", script: `cd ${TOP}; ls -lRA app tool`, judge: (result, plan) => noise(result).concat(sameLines(listed(result.out), expectedList(plan))) },
  { name: "git status, reads every file", script: `cd ${TOP}; git status --porcelain`, judge: exactly("") },
  { name: "git status", script: `cd ${TOP}; git status --porcelain`, judge: exactly("") },
  { name: "cp -r", script: `cd ${TOP}; cp -r ${PART} copy`, judge: exactly("") },
  { name: "git diff of the copy, reads both", script: `cd ${TOP}; git diff --no-index --quiet ${PART} copy; echo $?`, judge: exactly("0\n") },
  {
    name: "git status after changes",
    script: `cd ${TOP}; echo more >>app/node_modules/.bun/new; echo x >>${CHANGED}; git status --porcelain`,
    judge: exactly(` M ${CHANGED}\n?? app/node_modules/.bun/new\n?? copy/\n`),
  },
  { name: "rm -r", script: `cd ${TOP}; rm -r copy app/node_modules/.bun/new; ls`, judge: exactly("app\ntool\n") },
  { name: "find again", script: `cd ${TOP}; find app tool`, judge: (result, plan) => noise(result).concat(sameLines(linesOf(result.out), pathsIn(plan))) },
  { name: "cp -r of a quarter", script: `cd ${TOP}; cp -r tool tool-copy`, judge: exactly("") },
  { name: "git diff of a quarter, reads both", script: `cd ${TOP}; git diff --no-index --quiet tool tool-copy; echo $?`, judge: exactly("0\n") },
]

/** One step, while a second program works on files of its own, if there is one. */
export async function runStep(shell: Shell, plan: Plan, { name, script, judge }: Step, second = true): Promise<Outcome> {
  if (!second) {
    const alone = await shell.sh(script)
    return { name, ms: alone.ms, wrong: judge(alone, plan) }
  }
  await shell.sh("mkdir -p /work/own")
  const other = shell.sh("late busy /work/own 600000 /work/stop")
  const result = await shell.sh(script)
  await shell.sh("echo >/work/stop")
  const { out, err, status } = await other
  await shell.sh("rm -rf /work/stop /work/own")
  const waits = JSON.parse(out || "{}") as Waits
  const wrong = judge(result, plan)
  if (status !== 0 || !waits.turns) wrong.push(`the second program: ${out}${err}`)
  return { name, ms: result.ms, wrong, second: waits }
}
/** Some files of the tree, read from beginning to end. */
export function someContents({ files }: Plan, count: number): (readonly [path: string, contents: string])[] {
  const step = Math.floor(files.length / count)
  return Array.from({ length: count }, (_, i) => files[i * step]!).map(([path, size]) => [`${TOP}/${path}`, new TextDecoder().decode(contentsOf(path, size))])
}
