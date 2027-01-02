/**
 * The runtime without a page: in Bun from the sources, and in Node from the files that the package gives to Node. Both run the
 * cases of the page's calls that need neither a browser's disk nor its server, and cases of their own.
 */
import { existsSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import type { BunPlugin, Subprocess } from "bun"
import type { apps } from "../page/api/node/apps.ts"
import type { Answer, HostSetup, Named, Question } from "../page/api/node/host.ts"
import { MANIFEST, RECEIPTS } from "../hosts/programs.ts"
import { type Guest, guestOf } from "../runner/guests.ts"
import { guestsApart, kernelGuests } from "../runner/kernel-guests.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { PACKAGE } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
import { programFile } from "../runner/programs.ts"
import { ran } from "../runner/ran.ts"
import { MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import { answerOf, type TestRun } from "../runner/test-run.ts"
import { checkOutput, OF_CASES, olderPrograms } from "./page-calls.ts"

const Host = { Bun: "bun", Node: "node" } as const
type Host = (typeof Host)[keyof typeof Host]
const API = join(PACKAGE, "tests/kernel/page/api")
const Script = { Host: "host", Apps: "apps" } as const
type Script = (typeof Script)[keyof typeof Script]
const sourceOf = (script: Script): string => join(API, "node", `${script}.ts`)
/** One case starts eleven runtimes one after the other, and looks for up to a minute whether something of them is left. */
const HANG_MS = 2 * MINUTE_MS
const LEAVE_MS = 10_000
/** An app that is still there then is ended before its case is given up, so that the case can say what it had printed. */
const APP_MS = HANG_MS - 20_000
/**
 * The files of a runtime are in memory here, and most of these cases are about a disk. Of the others, four get their program from
 * the page's server, two change the browser's Web Locks inside a Worker, and the rest count the Workers of a page.
 */
const ONLY_IN_PAGE: readonly string[] = [
  "life: the first disk links once across preparation and opening",
  "life: the first disk returns shared memory when the page gives up during downloads",
  "life: a page refuses Workers that have other Web Locks, also while nobody looks at it",
  "adapters: a program that runs JavaScript doesn't start when its Worker has other Web Locks than the page, and the app hears why",
  "boot: a system that restarts itself finds its files again",
  "life: when a Worker ends by itself while its programs write, their files stay whole and are saved",
  "life: a file of the volume goes before the page's, which comes back once that is gone",
  "life: an /etc that is missing or a link has the page's files after the next start",
  "files: saved files are there in the next runtime, whole and with their modes",
  "files: a durable write is on the disk before the page goes on",
  "files: saved folders with thousands of names can be read, also while a file beside them is open",
  "files: a program that goes through a large file sees what was changed just ahead of it, on the disk",
  "files: nothing is left after the end, although calls still ran",
  "rooted: the next runtime knows what the last one replaced",
  "rooted: nothing is left after the end, although everything was open",
  "late-files: a file is still pending in the next runtime, and filled in the one after that",
  "late-files: nothing is left after the end, although programs still waited",
  "observe: the system counts, a program with threads adds its memory once, and nothing is left",
  "observe: a page with a limit hears what still fits",
  "observe: a program that begins with more than the limit has room for is refused, and others run",
  "observe: a program that begins with more than others counts with all that it may have, or with less",
  "observe: a program with threads hears that there is no memory for a fork, and can start others all the same",
  "observe: with room for one more it forks again and again",
  "mounts: what is saved comes back, and files in memory do not",
  "mounts: /tmp is on the saved disk, and empty at each start",
  "mounts: a tab that takes a volume over finds an empty /tmp",
  "mounts: a service listens again in /run after its page was closed without an end",
  "mounts: all files in memory share the budget, and it is as much as was said",
  "mounts: programs read time zones whatever the budget is, also when another one has filled it",
  "mounts: a program can fill /run or a mounted /tmp with files, and the saved ones keep their room",
  "terminals: nothing is left of any terminal after dispose()",
]
/** The cases bring these themselves. */
const APART = ["plain", "forker"]
/** As when a user brings it. */
const FROM_USER = { isUnprepared: true, isApart: true } as const
const ENDLESS: Guest = { ...guestOf(join(API, "node/endless.c")), ...FROM_USER }
/** What the cases with a folder of the computer run. */
const ASKS = "asks"
const IN_FOLDER = [ASKS, "folder-maps", "starts-late"].map((name) =>
  guestOf(join(API, `node/folder/${name}.c`)),
)
/** What is itself in that folder. */
const OF_FOLDER: Guest = { ...guestOf(join(API, "node/folder/thread-late.c")), ...FROM_USER }
interface AppCase {
  readonly app: keyof typeof apps
  readonly name: string
  /** All that it prints, and how its process ends. */
  readonly right: Readonly<Record<Host, string>>
  /** What is among its errors. */
  readonly reports?: string
}
const APPS: readonly AppCase[] = [
  {
    app: "endless",
    name: "a program that never looks for signals ends with its runtime, but in Bun dispose() reports it, and the process has to exit",
    right: {
      node: "disposed\nended with 0",
      bun: "Error: 1 threads of the runtime still run. If the process doesn't end by itself, call process.exit()\ndisposed\nthe process is still there\nended with 0",
    },
  },
  {
    app: "listener",
    name: "what a listener throws is reported, and the runtime goes on",
    // Bun counts it as an error of the process.
    right: { node: "written\ndisposed\nended with 0", bun: "written\ndisposed\nended with 1" },
    reports: "the listener's own",
  },
]
const NOT_THERE = "open: No such file or directory"
const NOT_OPEN = "read: Bad file descriptor"
const NO_FILE = "read: Is a directory"
const READ_ONLY = "Read-only file system"
const MISSING = "No such file or directory"
const IN_MOUNTS = [
  "crossMounts: false",
  [NOT_THERE, NOT_OPEN, "open: Permission denied", NOT_OPEN, NOT_THERE, NOT_THERE, NOT_OPEN],
  [NOT_THERE, NOT_OPEN, "open: 4", "read: a", "open: 5", "read: a", "open: 6"],
  [NO_FILE, `p${NO_FILE}`, "dir: 0"],
  ["names: ./ ../ ", "same: another, same disk", "same: another, another disk"],
  [`mkdir: ${READ_ONLY}`, ...Array<string>(4).fill(`mkdir: ${MISSING}`)],
  [`symlink: ${MISSING}`, NOT_THERE, NOT_THERE],
  "crossMounts: true",
  ["open: 4", "read: other", "open: 5", "read: other", NOT_THERE, "open: 6", "read: tmp"],
  ["open: 7", "read: a", "open: 8", "read: a", "open: 9", "read: a", "open: 10"],
  [NO_FILE, `p${NO_FILE}`, "dir: 0"],
  ["names: ./ ../ file ", "same: another, same disk", "same: another, another disk"],
  [`mkdir: ${READ_ONLY}`, `mkdir: ${MISSING}`, `mkdir: ${READ_ONLY}`, `mkdir: ${READ_ONLY}`],
  [`mkdir: ${MISSING}`, `symlink: ${READ_ONLY}`, `open: ${READ_ONLY}`, NOT_THERE],
  "not readOnly",
  `access: ${READ_ONLY}`,
  ["mode: 448", `chmod: ${READ_ONLY}`, `times: ${READ_ONLY}`, `date: ${READ_ONLY}`],
  ["open: 4", `fchmod: ${READ_ONLY}`, `futimes: ${READ_ONLY}`],
  [`mkdir: ${MISSING}`, NOT_THERE, `unlink: ${MISSING}`],
  ["truncate: Permission denied", "chmod: Permission denied"],
  ["rmdir: Resource busy", "unlink: Resource busy", "rename: Resource busy"],
  ["link: Cross-device link", "what is hidden is as it was"],
  ["with crossMounts", "mode: 448", "chmod: 0", "mkdir: 0", "link: Cross-device link"],
  "ended with 0",
]
  .flat()
  .join("\n")
const WITH_MOUNTS: AppCase = {
  app: "mounts",
  name: "other mounts in a folder are empty, and with crossMounts a part of it when they are of a disk",
  right: { node: IN_MOUNTS, bun: IN_MOUNTS },
}
const IN_OVERLAY = [
  ["open: 4", "flock: 0", "open: 5", "flock: Resource temporarily unavailable", "write: 1"],
  ["open: 6", "read: Held", "mode: 384", "chmod: 0", "rename: 0", "link: 0", "open: 7"],
  ["read: linked", "open: 8", "write: 3"],
  // As on Linux, a directory of the lower layer can only be copied.
  ["rename: Cross-device link", "unlink: 0", "lstat: No such file or directory"],
  ["size: 2", "truncate: 0", "the lower layer is as it was"],
  ["cu new Held linked moved private linked", "600", "ended with 0"],
]
  .flat()
  .join("\n")
const WITH_OVERLAY: AppCase = {
  app: "overlay",
  name: "programs change a folder that is an overlay, as the root of a container is",
  right: { node: IN_OVERLAY, bun: IN_OVERLAY },
}
/** Not every computer lets its users make mounts for themselves. */
const canMount = (): boolean =>
  Bun.which("unshare") !== null &&
  Bun.spawnSync(["unshare", "-Urm", "true"], { stdout: "ignore", stderr: "ignore" }).success
/** Helpers that no app gets. */
const TEST_CODE = /^(tests|testing|\.\.\/\.\.\/lab)\//
/** It hands on all of the core. Bun's bundler can't do that for a file that it leaves outside. */
const CORE_FOR_TESTS = "tests/kernel/core.ts"
const builtScript = (folder: string, script: Script): string => join(folder, "host", `${script}.js`)

/** The cases, as Node can read them. They get the runtime from the files that the package gives to Node. */
const shipped: BunPlugin = {
  name: "the package as Node has it",
  setup(build) {
    build.onResolve({ filter: /^\./ }, ({ path, importer }) => {
      const file = relative(PACKAGE, join(dirname(importer), path)).replace(/\.js$/, ".ts")
      const own = file === CORE_FOR_TESTS ? "kernel/core.ts" : file
      if (TEST_CODE.test(own)) return undefined
      const made = join(PACKAGE, "dist", own.replace(/\.ts$/, ".js"))
      if (!existsSync(made)) throw new Error(`${importer} needs ${file}, which Node doesn't get`)
      return { path: made, external: true }
    })
  },
}
async function build(folder: string): Promise<void> {
  await ran([
    process.execPath,
    join(import.meta.dir, "../runner/shell-package.ts"),
    planned.programs(folder, Kernel.New),
  ])
  const entrypoints = Object.values(Script).map(sourceOf)
  const outdir = dirname(builtScript(folder, Script.Host))
  const built = await Bun.build({
    entrypoints,
    target: "node",
    format: "esm",
    outdir,
    plugins: [shipped],
  })
  if (!built.success) throw new AggregateError(built.logs, "cannot build the scripts for Node")
}

/** One process, which is asked over its channel. */
class HostProcess {
  private readonly waiting = new Map<number, PromiseWithResolvers<unknown>>()
  private readonly begun = Promise.withResolvers<void>()
  /** Rejects when it ended before it could be asked. */
  readonly ready = this.begun.promise
  private readonly child: Subprocess<"ignore", "pipe", "pipe">
  private last = 0
  constructor(
    private readonly run: TestRun,
    cmd: string[],
  ) {
    this.child = Bun.spawn({
      cmd,
      cwd: PACKAGE,
      ipc: (answer: Answer) => this.hear(answer),
      serialization: "json",
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    void this.log(this.child.stdout)
    void this.log(this.child.stderr)
    void this.child.exited.then((code) => this.lose(`the process ended with ${code}`))
  }
  end(): void {
    this.child.kill("SIGKILL")
  }
  ask<T>(op: Question["op"], name = ""): Promise<T> {
    const id = this.last++
    const answer = Promise.withResolvers<unknown>()
    this.waiting.set(id, answer)
    this.child.send({ id, op, name } satisfies Question)
    return answer.promise as Promise<T>
  }
  /** Asks it to go, and answers how it did. Nothing is right. */
  async leave(): Promise<string | undefined> {
    await this.ask("leave")
    const code = await Promise.race([this.child.exited, Bun.sleep(LEAVE_MS)])
    return code === 0 ? undefined : `it ended with ${code}`
  }
  private hear({ id, value, error }: Answer): void {
    if (id < 0) return this.begun.resolve()
    const answer = this.waiting.get(id)
    this.waiting.delete(id)
    if (error === undefined) answer?.resolve(value)
    else answer?.reject(new Error(error))
  }
  private lose(why: string): void {
    this.begun.reject(new Error(why))
    for (const { reject } of this.waiting.values()) reject(new Error(why))
    this.waiting.clear()
  }
  private async log(from: ReadableStream<Uint8Array>): Promise<void> {
    const text = new TextDecoder()
    for await (const bytes of from) this.run.log(text.decode(bytes, { stream: true }).trimEnd())
  }
}
async function setupOf({ plan }: TestRun): Promise<string> {
  const listed = async (name: string) => Bun.file(await programFile(plan, name)).json()
  const { programs: rows } = await listed(MANIFEST)
  const receipts = await listed(RECEIPTS)
  const names = (rows as HostSetup["rows"])
    .map(({ id }) => id)
    .concat(APART, ENDLESS.name, OF_FOLDER.name, ASKS)
  const files = await Promise.all(
    names.map(async (id) => [id, await programFile(plan, `${id}.wasm`)] as const),
  )
  const shell = {
    wasm: await programFile(plan, "shell.wasm"),
    receipt: await programFile(plan, "shell-prepared.js"),
  }
  const setup: HostSetup = { rows, receipts, files: Object.fromEntries(files), shell }
  const path = join(plan.folder, `host-${plan.part}.json`)
  await Bun.write(path, JSON.stringify(setup))
  return path
}

/** Lets an app run to its end, and answers what is wrong with that. */
async function runApp(
  run: TestRun,
  command: readonly string[],
  { app, right, reports = "" }: AppCase,
): Promise<string | undefined> {
  const child = Bun.spawn(command.concat(app), {
    cwd: PACKAGE,
    stdout: "pipe",
    stderr: "pipe",
    timeout: APP_MS,
    killSignal: "SIGKILL",
  })
  run.closers.push(async () => child.kill("SIGKILL"))
  const [printed, errors] = await Promise.all(
    [child.stdout, child.stderr].map((from) => new Response(from).text()),
  )
  const got = `${printed}ended with ${await child.exited}`
  const wanted = right[run.plan.part as Host]
  if (got !== wanted) return `got ${got}, not ${wanted}\n${errors}`
  return errors!.includes(reports) ? undefined : `no ${reports} in ${errors}`
}

async function hostCalls(run: TestRun): Promise<void> {
  const { part, folder } = run.plan
  const setup = await setupOf(run)
  const areBuilt = part === Host.Node
  const commandFor = (script: Script): string[] => [
    part === Host.Node ? "node" : process.execPath,
    areBuilt ? builtScript(folder, script) : sourceOf(script),
    setup,
  ]
  const command = commandFor(Script.Host)
  let host = new HostProcess(run, command)
  run.closers.push(async () => host.end())
  await host.ready
  const again = async (): Promise<void> => {
    host.end()
    host = new HostProcess(run, command)
    await host.ready
  }
  const names = (await host.ask<Named[]>("names")).filter(
    ({ name }) => !ONLY_IN_PAGE.includes(name),
  )
  const calls = names.map((one) => ({
    name: one.name,
    known: one.fails,
    work: () => host.ask<string | undefined>("run", one.name),
  }))
  const programs = (await olderPrograms()).map((program) => ({
    name: `run: ${program.name}`,
    known: undefined,
    work: () => checkOutput(program, (path) => host.ask<string>("start", path)),
  }))
  const hasMounts = canMount()
  if (!hasMounts)
    run.log("this computer has no mounts of its own for a user, so two cases are left out")
  const alone = APPS.concat(hasMounts ? [WITH_MOUNTS, WITH_OVERLAY] : []).map((app) => ({
    name: `app: ${app.name}`,
    known: undefined,
    work: () => runApp(run, commandFor(Script.Apps), app),
  }))
  const cases = calls.concat(programs, alone)
  const last = {
    name: "the process ends by itself after all runtimes",
    known: undefined,
    work: () => host.leave(),
  }
  const describe = () => answerOf(host.ask<string>("describe"))
  for (const { name, work, known } of run.choose(cases.concat(last))) {
    const isRight = await run.test(name, work, { limitMs: HANG_MS, known, describe })
    // It may still have its runtime.
    if (!isRight) await again()
  }
}
const suite: Suite = {
  about: "`createRuntime()` in Node and Bun, without a page",
  engines: [Engine.Bun],
  kernels: ONLY_NEW,
  parts: Object.values(Host),
  usesPackage: true,
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  guests: async () =>
    guestsApart(...APART).concat(
      kernelGuests("clock"),
      ENDLESS,
      OF_FOLDER,
      IN_FOLDER,
      OF_CASES,
      (await olderPrograms()).map(({ guest }) => guest),
    ),
  build,
  run: hostCalls,
}
export default suite
