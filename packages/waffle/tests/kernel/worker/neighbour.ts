/**
 * A system with one program that has done nothing wrong: it holds text in its memory, reads from a pipe, has a file open and
 * waits. Whatever another program does beside it, this one must end as if it had been alone.
 */
// Without it the calls for sockets, events, terminals and named pipes would not be there, unless another test had loaded it.
import "../../../kernel/core-install.ts"
import type { Root } from "../callers.ts"
import { bootReleased } from "../check.ts"
import { type Result, sh } from "./driver.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { brokenRulesLocked } from "../audit/rules.ts"
import { coreNamed } from "../core/builds.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { P, ProcState, ROOT_UID, Signal, USER } from "../../../kernel/tables/layout.ts"
import type { ProgramHost } from "../../../kernel/worker/suspend-host.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import { sceneOf } from "../scene.ts"
import type { World } from "../world.ts"

const FILES = 6
const FILE_BYTES = 9000
const QUIET_MS = 15
/** For those that must not notice anything. On a busy computer they take long too. */
const HANG_MS = 20_000
/** The neighbour and the shell afterwards are the owner's. */
export const OWNER = { user: ROOT_UID }
export const NOT_DONE: unique symbol = Symbol("not done")
const GO = "/neighbour/go"
/** The shell keeps 3,000 numbers in a variable, with eight letters between them that no other program may ever have. `cat` waits on a pipe that the shell feeds after the gate opens. */
const SCRIPT = `s=not; x=$(seq -s "\${s}yours" 1 3000); exec 3</neighbour/f0; { while [ ! -e ${GO} ]; do cat /dev/null; read gate </neighbour/gate; done; echo "$x"; } | cat | sha256sum; cat <&3 | sha256sum; echo end $?`

export class Neighbourhood {
  private constructor(
    readonly host: ProgramHost<WorkerCalls>,
    readonly scene: World,
    private readonly expected: string,
    private readonly patterns: readonly Uint8Array[],
  ) {}

  static async open(more: Parameters<typeof bootReleased>[0] = {}): Promise<Neighbourhood> {
    const host = await bootReleased({ diagnostic: () => {}, ...more })
    const patterns = Array.from({ length: FILES }, (_, i) =>
      new Uint8Array(FILE_BYTES + i).fill(i + 1),
    )
    const scene = await sceneOf(host)
    const { root } = scene
    root.mkdir("/neighbour")
    for (const [i, bytes] of patterns.entries()) root.put(`/neighbour/f${i}`, bytes)
    root.put("/neighbour/gate", new Uint8Array(1))
    root.put(GO, new Uint8Array(1))
    for (const path of ["/work", "/tmp", "/home/user"])
      root.mkdir(path, undefined, { uid: USER, gid: USER })
    const { out, status } = await sh(host, SCRIPT, OWNER)
    if (status !== 0 || !/^(?:[a-f0-9]{64}  -\n){2}end 0\n$/.test(out))
      throw new Error(`The neighbour's control run failed: ${status}, ${out}`)
    root.unlink(GO)
    return new Neighbourhood(host, scene, out, patterns)
  }
  get root(): Root {
    return this.scene.root
  }

  /** Run `script` beside the neighbour. Answers what went wrong for anybody but the program itself. */
  async beside(
    script: string,
    limitMs = 1500,
    run: typeof sh = sh,
  ): Promise<{ readonly result: Result | undefined; readonly wrong: string[] }> {
    const { host } = this
    const wrong: string[] = []
    const neighbour = sh(host, SCRIPT, OWNER)
    await pause(QUIET_MS)
    const ran = run(host, script, { user: USER })
    const result = await within(ran, limitMs)
    if (result === NOT_DONE) {
      this.stop()
      // It ends when it has its next turn, and the other programs here have theirs before.
      for (let ms = 0; ms < HANG_MS && this.strangers().length > 0; ms += QUIET_MS)
        await pause(QUIET_MS)
      if (this.strangers().length > 0) wrong.push("a program that was killed goes on")
    }
    this.root.put(GO, new Uint8Array(1))
    const told = await within(neighbour, HANG_MS)
    this.root.unlink(GO)
    if (told === NOT_DONE) wrong.push("the neighbour does not end")
    else if (told.status !== 0 || told.out !== this.expected)
      wrong.push(
        `the neighbour says ${JSON.stringify(told.out.slice(0, 200))}, status ${told.status}, ${told.err.slice(0, 100)}`,
      )
    const shell = await within(
      sh(host, "echo a | cat; mkdir -p /root/q && rm -r /root/q && echo fine", OWNER),
      HANG_MS,
    )
    if (shell === NOT_DONE || shell.status !== 0 || shell.out !== "a\nfine\n")
      wrong.push(
        `a new shell says ${shell === NOT_DONE ? "nothing" : JSON.stringify([shell.out, shell.err, shell.status])}`,
      )
    wrong.push(...this.damage())
    return { result: result === NOT_DONE ? undefined : result, wrong }
  }

  /** The tables, and the neighbour's files. */
  damage(): string[] {
    const {
      host: { kernel, files },
      patterns,
    } = this
    const lock = new LockKeeper(kernel, kernel.worker)
    lock.take()
    const tables = { memory: kernel.memory, at: kernel.at, w: files.w, lock }
    const wrong = brokenRulesLocked(kernel, tables, coreNamed(process.env.LAB_CORE))
    for (const [i, bytes] of patterns.entries())
      if (!Buffer.from(this.root.read(`/neighbour/f${i}`)).equals(bytes))
        wrong.push(`the neighbour's file f${i} has changed`)
    return wrong
  }
  private live(): number[] {
    return liveIn(this.host.kernel)
  }
  /** The neighbour starts programs too, so the user tells them apart. */
  private strangers(): number[] {
    return this.live().filter((slot) => this.host.kernel.proc(slot, P.Uid) === USER)
  }
  private stop(): void {
    for (const slot of this.strangers()) kill(this.scene, slot)
  }
}

/** Root ends the program in this row. */
export function kill({ kernel, by, tasks: [root] }: World, slot: number): void {
  const pid = kernel.proc(slot, P.Pid)
  if (pid <= 0) throw new Error(`No program in slot ${slot}`)
  const result = by.call(root!, "kill", pid, Signal.KILL)
  if (result !== 0) throw new Error(`Cannot kill ${pid}: ${result}`)
}
export const liveIn = (kernel: Scheduler): number[] =>
  Array.from({ length: kernel.procHigh }, (_, slot) => slot).filter((slot) =>
    [ProcState.Running, ProcState.Ready].includes(kernel.proc(slot, P.State)),
  )
export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))
export async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof NOT_DONE> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<typeof NOT_DONE>(
    (resolve) => (timer = setTimeout(() => resolve(NOT_DONE), ms)),
  )
  const first = await Promise.race([work, late])
  clearTimeout(timer)
  return first
}
