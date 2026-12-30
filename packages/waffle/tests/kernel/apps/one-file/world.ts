/** Starts of programs, with somebody else who does something at one of their steps. */
import { appCount } from "../trees.ts"
import { expect } from "bun:test"
import { ChildCode, Open } from "../../../../kernel/abi/wire.ts"
import { admit } from "../../../../kernel/worker/admission/admit.ts"
import { compile } from "../../../../kernel/worker/compile.ts"
import { type HostOptions, Spread } from "../../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { bootWith, pageFor, usualCore } from "../../check.ts"
import { codeOf, startErrnoOf } from "../../../../kernel/abi/child-status.ts"
import { Files, type RustCore } from "../../core.ts"
import { NONE, Signal, signaled } from "../../../../kernel/tables/layout.ts"
import { openFiles, sceneOf } from "../../scene.ts"
import { type AnyRustCore, BIRTH, fixtureBinding, type OwnCore, ownCore } from "../own-core.ts"
import { type Page, pageOn } from "../page.ts"
import { type Change, clear, put, RUNNABLE } from "./changes.ts"
import { type Done, OtherProcess, patient, WAITS, whole } from "./other-process.ts"
import { ending, execs, LARGE, LOOKED_AT, ONE, OTHER, spawns, SYSTEM, TWO } from "./programs.ts"
import { auditKernel } from "../../audit/kernel.ts"
import { auditFiles } from "../../audit/files.ts"

export const HANG_MS = 120_000
const MOST_LOOKS = 10_000

export const boot = (options: Parameters<typeof bootWith>[3] = {}): Promise<SuspendHost> =>
  bootWith(
    [{ id: "system", path: "/usr/bin/system", aliases: [] }],
    () => ending(SYSTEM),
    undefined,
    { diagnostic: () => {}, ...options },
  )

/** What happens right before the next step. */
let between = (): void => {}
/** How many calls for a start each Worker has made in the world that was made last, by its number. */
let taken: number[] = []
function stepIn(worker: number): void {
  taken[worker] = (taken[worker] ?? 0) + 1
  between()
}
class WatchedFiles extends Files {
  /** A step inside of a change is none: nobody else can do anything then. */
  private step(): void {
    // The lock has the number of the Worker plus one, because 0 is nobody.
    if (!this.lock.held()) stepIn(this.lock.owner - 1)
  }
  override stat(...given: Parameters<Files["stat"]>): number {
    this.step()
    return super.stat(...given)
  }
  override open(...given: Parameters<Files["open"]>): number {
    this.step()
    return super.open(...given)
  }
  override fstat(...given: Parameters<Files["fstat"]>): number {
    this.step()
    return super.fstat(...given)
  }
  override readAt(...given: Parameters<Files["readAt"]>): number {
    this.step()
    return super.readAt(...given)
  }
  override close(handle: number): number {
    this.step()
    return super.close(handle)
  }
}
/** Its steps are the calls for a start. What one of them does in Rust is a change of its own, or only a look. */
const watched = (OfBuild: AnyRustCore): AnyRustCore =>
  class extends OfBuild {
    override findProgram(
      ...given: Parameters<RustCore["findProgram"]>
    ): ReturnType<RustCore["findProgram"]> {
      stepIn(this.worker)
      return super.findProgram(...given)
    }
    override openProgram(
      ...given: Parameters<RustCore["openProgram"]>
    ): ReturnType<RustCore["openProgram"]> {
      stepIn(this.worker)
      return super.openProgram(...given)
    }
    override openedProgram(
      ...given: Parameters<RustCore["openedProgram"]>
    ): ReturnType<RustCore["openedProgram"]> {
      stepIn(this.worker)
      return super.openedProgram(...given)
    }
    override readProgram(
      ...given: Parameters<RustCore["readProgram"]>
    ): ReturnType<RustCore["readProgram"]> {
      stepIn(this.worker)
      return super.readProgram(...given)
    }
    override forgetProgram(
      ...given: Parameters<RustCore["forgetProgram"]>
    ): ReturnType<RustCore["forgetProgram"]> {
      stepIn(this.worker)
      return super.forgetProgram(...given)
    }
  }
/** Lets another Worker start every program, and starts what others give it. */
export class ApartHost extends SuspendHost {
  protected override mustLeave(): boolean {
    return true
  }
}
const SECOND = 1
/** A second Worker beside that of `host`, with the same core. It starts whatever that one doesn't. */
export function beside(
  { files, kernel: { memory, at }, image, core }: SuspendHost,
  {
    coreOf = usualCore,
    ...options
  }: Pick<HostOptions, "compile" | "checked" | "memory" | "elsewhere"> & OwnCore,
  Host = SuspendHost,
  OwnFiles = Files,
): SuspendHost {
  pageFor(files).page.allow(SECOND, BIRTH)
  const binding = fixtureBinding(
    { memory, at, number: SECOND, bell: undefined, birth: BIRTH },
    core?.modules,
    coreOf,
    () => new OwnFiles(memory, at, SECOND + 1),
  )
  const host = new Host(binding, image, {
    spread: Spread.NONE,
    askTurn: (turn) => void setImmediate(turn),
    companion: () => Promise.reject(new Error("nobody forks")),
    // Both Workers have the same page.
    want: (question) => files.questions.tell?.(question),
    ...options,
  })
  host.open()
  return host
}
/** Once no program runs, only the instances count that these Workers keep. Bytes for a compiler that was told to stop count until it has. */
export async function countIsRight(hosts: readonly SuspendHost[]): Promise<void> {
  const { kernel } = hosts[0]!
  const kept = (): number => hosts.reduce((sum, { slots }) => sum + slots.held, 0)
  for (let i = 0; i < MOST_LOOKS && kernel.memoryHeld() !== kept(); i++) await Bun.sleep(1)
  expect(kernel.memoryHeld()).toBe(kept())
}
export interface Options extends NonNullable<Parameters<typeof bootWith>[3]> {
  /** Every program is started by another Worker than the one that was asked to. */
  readonly isApart?: boolean
}
const SOURCES = [ending(SYSTEM), ONE, TWO].map((bytes) => Buffer.from(bytes))
const ADMISSION = { admitter: async () => admit }
export const compileChecked: HostOptions["compile"] = async (id, source, checked, signal) => {
  between()
  const compiled = await compile(id, source, ADMISSION, checked, signal)
  // Never a mixture of two, and under the number of the system's program only that one.
  if (source.length > LARGE) expect(SOURCES.some((bytes) => bytes.equals(source))).toBe(true)
  if (id !== NONE) expect(SOURCES[0]!.equals(source)).toBe(true)
  between()
  return compiled
}

/** Somebody does something in the middle of a start of the program `pid`. */
type Deed = (pid: number) => Done
export const NOTHING: Deed = () => 0
/** Distinct from a program that exits with the signal number, including the parent in spawns. */
export const KILLED = -Signal.KILL
export interface World extends Page {
  readonly other: OtherProcess
  /** How many steps each Worker has taken so far, by its number. Compiling counts for none of them. */
  readonly steps: readonly number[]
  /**
   * How the program at `path` ends, when `deed` happens before step `step` of its start. `NONE` when the start has fewer
   * steps.
   */
  run(dir: string, path: string, deed: Deed, step: number): Promise<number>
  /** The wait status before an exit code or a start error is extracted. */
  runStatus(dir: string, path: string, deed: Deed, step: number): Promise<number>
  /** Nothing is left of the programs that have ended, and no file is open or counts but those that were at the beginning. */
  isClean(): Promise<void>
}
export async function world({ isApart = false, ...options }: Options = {}): Promise<World> {
  const Host = isApart ? ApartHost : SuspendHost
  const own = { compile: compileChecked, ...ownCore(watched) }
  const steps = isApart ? [0, 0] : [0]
  taken = steps
  const host = await boot({
    Files: WatchedFiles,
    Host,
    ...own,
    ...options,
  })
  const { files } = host
  const hosts = [host]
  if (isApart) hosts.push(beside(host, own, Host, WatchedFiles))
  const scene = await sceneOf(host)
  const other = new OtherProcess(scene)
  // Every system begins with the folder above it.
  await whole(() => other.mkdir("/work/x"))
  for (const [name, bytes] of STARTERS)
    await whole(() => other.write(`/work/${name}`, Open.CREAT, bytes, RUNNABLE))
  const page = await pageOn(host)
  const runStatus: World["runStatus"] = async (dir, path, deed, step) => {
    let [left, pid] = [step, NONE]
    let result: Done = WAITS
    between = () => {
      if (left-- > 0 || result !== WAITS) return
      result = deed(pid)
    }
    pid = page.start(path, { cwd: dir })
    expect(pid).toBeGreaterThan(0)
    expect(appCount(page.kernel, pid)).toBe(1)
    const [who, status] = await page.ended()
    expect(who).toBe(pid)
    while (appCount(page.kernel, pid) > 0) await Bun.sleep(1)
    between = () => {}
    if (left >= 0) return NONE
    if (result === WAITS) result = await patient(() => deed(pid))
    expect(result).toBeGreaterThanOrEqual(0)
    return status
  }
  const run: World["run"] = async (...given) => {
    const status = await runStatus(...given)
    if (status === NONE) return NONE
    if (status === signaled(Signal.KILL)) return KILLED
    expect(codeOf(status)).toBe(ChildCode.EXITED)
    return startErrnoOf(status) || status >> 8
  }
  // The programs that start others are compiled then, and take no steps for that.
  await put(other, "/work/before")
  for (const [name, , end] of STARTERS)
    expect(await run("/work/before", `/work/${name}`, NOTHING, 0)).toBe(end)
  const opened = openFiles(scene)
  const isClean = async (): Promise<void> => {
    const wrong = auditFiles(host.kernel, files).concat(
      auditKernel(host.kernel),
      auditKernel(page.kernel),
    )
    expect(wrong).toEqual([])
    expect(openFiles(scene)).toBe(opened)
    await countIsRight(hosts)
  }
  return { ...page, other, steps, run, runStatus, isClean }
}

/** Programs that start another one, and how that ends. */
const STARTERS = [
  ["execs", execs("l"), LOOKED_AT],
  ["spawns", spawns("l"), LOOKED_AT],
  ["execs-script", execs("script"), LOOKED_AT],
  ["spawns-script", spawns("script"), LOOKED_AT],
  ["spawns-first", spawns("l", "first:"), OTHER],
  ["spawns-second", spawns("l", "none:"), LOOKED_AT],
] as const
export const COMMAND = ["a command of the page", "l"] as const
export const EXECS = ["a program that execs", "/work/execs"] as const
export const SPAWNS = ["a program that spawns", "/work/spawns"] as const
export const SCRIPT = ["a script", "script"] as const
export const EXECS_SCRIPT = ["a program that execs a script", "/work/execs-script"] as const
export const SPAWNS_FIRST = [
  "a program that spawns from the first folder",
  "/work/spawns-first",
] as const
export const SPAWNS_SECOND = [
  "a program that spawns from the second folder",
  "/work/spawns-second",
] as const
export const SPAWNS_SCRIPT = ["a program that spawns a script", "/work/spawns-script"] as const
type Start = readonly [start: string, path: string]
type Row = [start: string, change: string, path: string, does: Change]
export const rowsOf = (starts: readonly Start[], changes: readonly Change[]): Row[] =>
  starts.flatMap(([start, path]) =>
    changes.map((change): Row => [start, change.name, path, change]),
  )

/** Starts `path` again and again, and each time `change` happens one step later. Answers how those starts ended. */
export const everyStep = async (options: Options, path: string, change: Change) =>
  everyStepIn(await world(options), path, change)
/** The same in a world that the test has made, so that it can look at `steps` afterwards. */
export async function everyStepIn(
  { other, run, isClean }: World,
  path: string,
  change: Change,
): Promise<Set<number>> {
  const ends = new Set<number>()
  for (let step = 0; ; step++) {
    const dir = `/work/${step}`
    await put(other, dir)
    const end = await run(dir, path, () => change.does(other, dir), step)
    if (end === NONE) return ends
    ends.add(end)
    // Whatever that start has made of it, each file is still what it is, and so is the system's.
    expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(change.after)
    expect(await run(dir, `${dir}/two`, NOTHING, 0)).toBe(OTHER)
    expect(await run(dir, "/usr/bin/system", NOTHING, 0)).toBe(SYSTEM)
    await clear(other, dir)
    await isClean()
  }
}
