/**
 * A system with one program that has done nothing wrong: it holds text in its memory, reads from a pipe, has a file open and
 * waits. Whatever another program does beside it, this one must end as if it had been alone.
 */
// Without it the calls for sockets, events, terminals and named pipes would not be there, unless another test had loaded it.
import "../../../kernel/core-install.ts"
import { bootReleased } from "../check.ts"
import { type Result, sh } from "../../../kernel/worker/driver.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import { type Kernel, P, ProcState, ROOT_UID, brokenRulesLocked } from "../core.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"

const FILES = 6
const FILE_BYTES = 9000
const QUIET_MS = 15
/** For those that must not notice anything. On a busy computer they take long too. */
const HANG_MS = 20_000
const STRANGER = 1000
/** The neighbour and the shell afterwards are the owner's. */
export const OWNER = { user: ROOT_UID }
export const NOT_DONE: unique symbol = Symbol("not done")
const GO = "/neighbour/go"
/** The shell keeps 3,000 numbers in a variable, with eight letters between them that no other program may ever have. `cat` waits on a pipe that the shell feeds after the gate opens. */
const SCRIPT = `s=not; x=$(seq -s "\${s}yours" 1 3000); exec 3</neighbour/f0; { while [ ! -e ${GO} ]; do cat /dev/null; read gate </neighbour/gate; done; echo "$x"; } | cat | sha256sum; cat <&3 | sha256sum; echo end $?`

export class Neighbourhood {
  private constructor(
    readonly host: SuspendHost,
    private readonly expected: string,
    private readonly patterns: readonly Uint8Array[],
  ) {}

  static async open(more: Partial<HostOptions> = {}): Promise<Neighbourhood> {
    const host = await bootReleased({ diagnostic: () => {}, ...more })
    const patterns = Array.from({ length: FILES }, (_, i) =>
      new Uint8Array(FILE_BYTES + i).fill(i + 1),
    )
    for (const [i, bytes] of patterns.entries()) await host.files.put(`/neighbour/f${i}`, bytes)
    await host.files.put("/neighbour/gate", new Uint8Array(1))
    await host.files.put(GO, new Uint8Array(1))
    for (const path of ["/work", "/tmp", "/home/user"]) {
      host.files.makeDirs(path)
      host.files.chown(1, path, STRANGER, STRANGER)
    }
    const { out } = await sh(host, SCRIPT, OWNER)
    close(host)
    return new Neighbourhood(host, out, patterns)
  }

  /** Run `script` beside the neighbour. Answers what went wrong for anybody but the program itself. */
  async beside(
    script: string,
    limitMs = 1500,
  ): Promise<{ readonly result: Result | undefined; readonly wrong: string[] }> {
    const { host } = this
    const wrong: string[] = []
    const neighbour = sh(host, SCRIPT, OWNER)
    await pause(QUIET_MS)
    const asked = this.live()
    const ran = sh(host, script)
    makeStranger(host.kernel, asked)
    const result = await within(ran, limitMs)
    if (result === NOT_DONE) {
      this.stop()
      // It ends when it has its next turn, and the other programs here have theirs before.
      for (let ms = 0; ms < HANG_MS && this.strangers().length > 0; ms += QUIET_MS)
        await pause(QUIET_MS)
      if (this.strangers().length > 0) wrong.push("a program that was killed goes on")
    }
    await host.files.put(GO, new Uint8Array(1))
    const told = await within(neighbour, HANG_MS)
    close(host)
    if (told === NOT_DONE) wrong.push("the neighbour does not end")
    else if (told.out !== this.expected)
      wrong.push(
        `the neighbour says ${JSON.stringify(told.out.slice(0, 200))}, status ${told.status}, ${told.err.slice(0, 100)}`,
      )
    const shell = await within(
      sh(host, "echo a | cat; mkdir -p /root/q && rm -r /root/q && echo fine", OWNER),
      HANG_MS,
    )
    if (shell === NOT_DONE || shell.out !== "a\nfine\n")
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
    kernel.mutex.take()
    const wrong = brokenRulesLocked(kernel, files)
    for (const [i, bytes] of patterns.entries()) {
      const handle = files.open(1, `/neighbour/f${i}`, 1024, 0)
      const into = new Uint8Array(bytes.length + 10)
      const n = handle < 0 ? handle : files.read(handle, into, 0)
      if (handle > 0) files.close(handle)
      if (n !== bytes.length || bytes.some((byte, at) => into[at] !== byte))
        wrong.push(`the neighbour's file f${i} has changed: ${n}`)
    }
    return wrong
  }
  private live(): number[] {
    return liveIn(this.host.kernel)
  }
  /** The neighbour starts programs too, so the user tells them apart. */
  private strangers(): number[] {
    return this.live().filter((slot) => this.host.kernel.proc(slot, P.Uid) === STRANGER)
  }
  private stop(): void {
    const { kernel } = this.host
    for (const slot of this.strangers()) kernel.kill(kernel.proc(slot, P.Pid), 9)
  }
}

export const liveIn = (kernel: Kernel): number[] =>
  Array.from({ length: kernel.procHigh }, (_, slot) => slot).filter((slot) =>
    [ProcState.Running, ProcState.Ready].includes(kernel.proc(slot, P.State)),
  )
/** What has just been started is another user, who may only change `/work`, `/tmp` and its home. It does not run yet. */
export function makeStranger(kernel: Kernel, others: readonly number[]): void {
  for (const slot of liveIn(kernel)) {
    if (others.includes(slot) || kernel.proc(slot, P.Parent) < 0) continue
    kernel.setProc(slot, P.Uid, STRANGER)
    kernel.setProc(slot, P.Gid, STRANGER)
  }
}

/** Whoever called last decides for whom the store looks, so say that it is the system. */
function close({ files }: SuspendHost): void {
  files.actFor(0, 0)
  files.unlink(1, GO)
}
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
