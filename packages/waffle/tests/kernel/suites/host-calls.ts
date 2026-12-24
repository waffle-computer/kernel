/**
 * The runtime without a page: in Bun from the sources, and in Node from the files that the package gives to Node. Both run the
 * cases of the page's calls that need neither a browser's disk nor its server, and cases of their own.
 */
import { existsSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import type { BunPlugin, Subprocess } from "bun"
import type { Answer, HostSetup, Question } from "../page/api/node/host.ts"
import { MANIFEST, RECEIPTS } from "../hosts/programs.ts"
import { guestOf } from "../runner/guests.ts"
import { guestsApart, kernelGuests } from "../runner/kernel-guests.ts"
import { Engine, When } from "../runner/names.ts"
import { PACKAGE } from "../runner/places.ts"
import { programFile } from "../runner/programs.ts"
import { MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { checkOutput, olderPrograms } from "./page-calls.ts"

const Host = { Bun: "bun", Node: "node" } as const
const SCRIPT = join(PACKAGE, "tests/kernel/page/api/node/host.ts")
const API = join(PACKAGE, "tests/kernel/page/api")
/** One case starts 30 runtimes one after the other, which takes a busy computer longer than half a minute. */
const HANG_MS = 2 * MINUTE_MS
const LEAVE_MS = 10_000
/**
 * The files of a runtime are in memory here, and these cases are about a disk, but for the last ones: two get their program from
 * the page's server, and one counts the Workers of a page.
 */
const ONLY_IN_PAGE: readonly string[] = [
  "files: saved files are there in the next runtime, whole and with their modes",
  "files: a durable write is on the disk before the page goes on",
  "files: nothing is left after the end, although calls still ran",
  "rooted: the next runtime knows what the last one replaced",
  "rooted: nothing is left after the end, although everything was open",
  "observe: the system counts, a program with threads adds its memory once, and nothing is left",
  "observe: a page with a limit hears what still fits",
  "terminals: nothing is left of any terminal after dispose()",
]
/** The cases bring these themselves. */
const APART = ["plain", "forker"]
/** Helpers that no app gets. */
const TEST_CODE = /^(tests|testing|\.\.\/\.\.\/lab)\//
/** It hands on all of the core. Bun's bundler can't do that for a file that it leaves outside. */
const CORE_FOR_TESTS = "tests/kernel/core.ts"
const nodeScript = (folder: string): string => join(folder, "host/host.js")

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
  // What Node gets may be from another commit.
  await Bun.$`bun prepare.ts`.cwd(PACKAGE).quiet()
  const built = await Bun.build({
    entrypoints: [SCRIPT],
    target: "node",
    format: "esm",
    outdir: dirname(nodeScript(folder)),
    plugins: [shipped],
  })
  if (!built.success) throw new AggregateError(built.logs, `cannot build ${SCRIPT}`)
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
  const names = (rows as HostSetup["rows"]).map(({ id }) => id).concat(APART)
  const files = await Promise.all(
    names.map(async (id) => [id, await programFile(plan, `${id}.wasm`)] as const),
  )
  const path = join(plan.folder, `host-${plan.part}.json`)
  await Bun.write(
    path,
    JSON.stringify({ rows, receipts, files: Object.fromEntries(files) } satisfies HostSetup),
  )
  return path
}

async function hostCalls(run: TestRun): Promise<void> {
  const { part, folder } = run.plan
  const setup = await setupOf(run)
  const command =
    part === Host.Node ? ["node", nodeScript(folder), setup] : [process.execPath, SCRIPT, setup]
  let host = new HostProcess(run, command)
  run.closers.push(async () => host.end())
  await host.ready
  const again = async (): Promise<void> => {
    host.end()
    host = new HostProcess(run, command)
    await host.ready
  }
  const names = (await host.ask<string[]>("names")).filter((name) => !ONLY_IN_PAGE.includes(name))
  const calls = names.map((name) => ({
    name,
    work: () => host.ask<string | undefined>("run", name),
  }))
  const programs = (await olderPrograms()).map((program) => ({
    name: `run: ${program.name}`,
    work: () => checkOutput(program, (path) => host.ask<string>("start", path)),
  }))
  const cases = calls.concat(programs)
  const last = { name: "the process ends by itself after all runtimes", work: () => host.leave() }
  for (const { name, work } of run.choose(cases.concat(last)))
    if (!(await run.test(name, work, { limitMs: HANG_MS, describe: () => host.ask("describe") })))
      // It may still have its runtime.
      await again()
}
const suite: Suite = {
  about: "`createRuntime()` in Node and Bun, without a page",
  engines: [Engine.Bun],
  kernels: ONLY_NEW,
  parts: Object.values(Host),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  guests: async () =>
    guestsApart(...APART).concat(
      kernelGuests("clock"),
      ["commands/tree.c", "rooted/rival.c", "streams/yes.c", "terminals/glass.c"].map((file) =>
        guestOf(join(API, file)),
      ),
      (await olderPrograms()).map(({ guest }) => guest),
    ),
  build,
  run: hostCalls,
}
export default suite
