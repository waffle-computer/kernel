/** Processes on real Linux, in a tree of files that only they have. Each makes the system calls that it is told, see `caller.c`. */
import {
  closeSync,
  constants as files,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  type Stats,
  statSync,
  writeSync,
} from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Sys } from "./numbers.ts"

/** The same numbers are in `caller.c`. */
const MEMORY_AT = 0x1_0000_0000
export const ROOM = 1 << 20
export const TERMINALS = 1024 + 400
const GIVE_UP = 40
export const Own = { FORK: -1, HANDLE: -2 } as const
const PROCESSES = 128
/** In the memory of a process, behind all that calls use. */
const HANDLED_AT = ROOM - 8
/** The sandbox has no room for more. */
export const TOO_MANY = -11
const USERS = 4
/** One of its processes: the place of its memory and its FIFOs, and its own number inside. */
export interface Caller {
  readonly process: number
  readonly pid: number
}
/** Number 1 of the sandbox. It looks at things for the test, and is no part of a case. */
export const OBSERVER: Caller = { process: PROCESSES - 1, pid: 1 }
const REQUEST_WORDS = 7
/** A call that sleeps for so long in one place has to wait. Nothing else here takes as long, so a busy computer only makes it slower. */
const LOOKS = 12
const [NAP_MS, SETTLED_MS] = [0.25, 3] as const
/** Most calls are over before somebody could sleep. */
const QUICK_TRIES = 20
export const REPLY_LIMIT_MS = 10_000
/** The first letter of State in /proc/<pid>/status, also in /proc/<pid>/stat. */
export const State = { ASLEEP: "S", STOPPED: "T", ZOMBIE: "Z", DEAD: "X" } as const

const napping = new Int32Array(new SharedArrayBuffer(4))
export const nap = (ms: number): void => void Atomics.wait(napping, 0, 0, ms)

/** Where `buildCaller` puts the program that runs in each sandbox. */
export const callerIn = (folder: string): string => join(folder, "caller")
export async function buildCaller(folder: string): Promise<void> {
  const source = fileURLToPath(new URL("caller.c", import.meta.url))
  const child = Bun.spawn(["cc", "-O1", "-o", callerIn(folder), source], { stderr: "inherit" })
  if ((await child.exited) !== 0) throw new Error("no C compiler for Linux's side")
}

/** A call that has to wait. */
export const WAITS = Symbol("waits")
/** The process is over, so nobody answers. */
export const LEFT = Symbol("left")
type Answered = bigint | typeof WAITS | typeof LEFT

/** Starts a program as number 1 of a sandbox, which ends with this process, however that ends. */
export const LAUNCH: readonly string[] =
  "setpriv --pdeathsig KILL unshare --user --map-auto --map-root-user --mount --pid --net --fork --kill-child".split(
    " ",
  )

export class Sandbox {
  private readonly requests: number[] = []
  private readonly answers: number[] = []
  /** The number that this computer gives each process, by that inside. */
  private readonly outside = new Map<number, number>()
  private readonly waiting = new Set<number>()
  private taken = USERS
  private memory = -1
  private constructor(
    readonly folder: string,
    private readonly child: Bun.Subprocess,
  ) {}
  static async make(caller: string, scratch: string): Promise<Sandbox> {
    const folder = await mkdtemp(join(scratch, "linux-"))
    const [memory, fifos, root] = ["memory", "fifos", "root"].map((name) => join(folder, name))
    await Bun.write(memory!, "")
    await mkdir(fifos!)
    await mkdir(root!)
    const names = Array.from({ length: PROCESSES * 2 }, (_, i) => join(fifos!, String(i)))
    await Bun.$`mkfifo ${names} && truncate -s ${PROCESSES * ROOM} ${memory!}`.quiet()
    const child = Bun.spawn(LAUNCH.concat(caller, memory!, fifos!, root!, String(PROCESSES)), {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    })
    const sandbox = new Sandbox(folder, child)
    sandbox.memory = openSync(memory!, "r+")
    names.forEach((name, i) => {
      const isRequest = i % 2 === 0
      const flags = files.O_RDWR | (isRequest ? 0 : files.O_NONBLOCK)
      ;(isRequest ? sandbox.requests : sandbox.answers).push(openSync(name, flags))
    })
    try {
      for (let process = 0; process < USERS; process++) sandbox.awaitReady(process)
      sandbox.awaitReady(OBSERVER.process)
    } catch (error) {
      await sandbox.close()
      throw error
    }
    return sandbox
  }
  /** A reply proves this idle process has reached its request loop after startup or a handler. */
  awaitReady(process: number): void {
    const request = new BigInt64Array(REQUEST_WORDS)
    request[0] = BigInt(Sys.GETPID)
    writeSync(this.requests[process]!, new Uint8Array(request.buffer))
    this.waitForReply(process, `Linux process ${process} did not reach its request loop`)
  }
  /** The observer has no second program that could wake it. Read its outstanding reply
   * without interrupting or reissuing a call that may already have changed the files.
   */
  finishObserver(number: number): bigint {
    this.waiting.delete(OBSERVER.process)
    return this.waitForReply(OBSERVER.process, `Linux observer did not answer call ${number}`)
  }
  private waitForReply(process: number, failure: string): bigint {
    const end = performance.now() + REPLY_LIMIT_MS
    const answer = new BigInt64Array(1)
    while (!this.hasAnswered(process, answer)) {
      if (performance.now() > end) throw new Error(failure)
      nap(NAP_MS)
    }
    return answer[0]!
  }
  async close(): Promise<void> {
    this.child.kill("SIGKILL")
    await this.child.exited
    for (const fd of this.requests.concat(this.answers, this.memory)) closeSync(fd)
    await rm(this.folder, { recursive: true, force: true })
  }

  /** Where the memory of a process is, as it sees it. */
  addressOf = (process: number, at: number): number => MEMORY_AT + process * ROOM + at
  put(process: number, at: number, bytes: Uint8Array): void {
    writeSync(this.memory, bytes, 0, bytes.length, process * ROOM + at)
  }
  get(process: number, at: number, length: number): Uint8Array {
    const bytes = new Uint8Array(length)
    readSync(this.memory, bytes, 0, length, process * ROOM + at)
    return bytes
  }

  /** What the call has returned: a negative number of Linux for a mistake. */
  call({ process, pid }: Caller, number: number, ...args: readonly number[]): Answered {
    this.giveUp({ process, pid })
    if (pid !== OBSERVER.pid && this.isOver(pid)) return LEFT
    const request = new BigInt64Array(REQUEST_WORDS)
    request[0] = BigInt(number)
    args.forEach((arg, i) => (request[i + 1] = BigInt(arg)))
    writeSync(this.requests[process]!, new Uint8Array(request.buffer))
    return this.answer(process, pid, number)
  }
  private answer(process: number, pid: number, number: number): Answered {
    const answer = new BigInt64Array(1)
    for (let tries = 0; tries < QUICK_TRIES; tries++)
      if (this.hasAnswered(process, answer)) return answer[0]!
    for (let looks = 0; looks < LOOKS;) {
      if (this.hasAnswered(process, answer)) return answer[0]!
      nap(NAP_MS)
      const state = this.stateOf(pid, number)
      if (state === "over") return this.hasAnswered(process, answer) ? answer[0]! : LEFT
      looks = state === "asleep" ? looks + 1 : 0
    }
    this.waiting.add(process)
    return WAITS
  }
  private hasAnswered(process: number, answer: BigInt64Array): boolean {
    try {
      return readSync(this.answers[process]!, new Uint8Array(answer.buffer)) > 0
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return false
      throw error
    }
  }
  /** Whether it sleeps in this call. */
  private stateOf(pid: number, number: number): "asleep" | "at work" | "over" {
    const outside = this.outsideOf(pid)
    try {
      const stat = readFileSync(`/proc/${outside}/stat`, "latin1")
      const state = stat[stat.lastIndexOf(")") + 2]
      if (state === State.ZOMBIE || state === State.DEAD) return "over"
      if (state !== State.ASLEEP && state !== State.STOPPED) return "at work"
      const [now] = readFileSync(`/proc/${outside}/syscall`, "latin1").split(" ")
      // In front of a request it reads too, but from a FIFO of the test.
      return Number(now) === number && (number !== Sys.READ || !this.isIdle(outside))
        ? "asleep"
        : "at work"
    } catch (error) {
      // /proc can lose the sleeping syscall between the state and syscall reads.
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return "at work"
      return "over"
    }
  }
  private isIdle(outside: number): boolean {
    const [, fd] = readFileSync(`/proc/${outside}/syscall`, "latin1").split(" ")
    return Number(fd) >= 1024
  }
  /** Whether the call that waited goes on by now. */
  hasGoneOn(process: number): boolean {
    if (!this.waiting.has(process)) return false
    nap(SETTLED_MS)
    if (!this.hasAnswered(process, new BigInt64Array(1))) return false
    this.waiting.delete(process)
    return true
  }
  /** As when a handler jumps out of the call. */
  giveUp({ process, pid }: Caller): void {
    if (!this.waiting.delete(process)) return
    if (this.hasAnswered(process, new BigInt64Array(1))) return
    globalThis.process.kill(this.outsideOf(pid), GIVE_UP)
  }
  /** Finds all processes of this sandbox again. */
  outsideOf(pid: number): number {
    const known = this.outside.get(pid)
    if (known !== undefined) return known
    const look = (parent: number): void => {
      const text = readFileSync(`/proc/${parent}/task/${parent}/children`, "latin1")
      for (const child of text
        .split(" ")
        .filter((one) => one !== "")
        .map(Number)) {
        const status = readFileSync(`/proc/${child}/status`, "latin1")
        const inside = /^NSpid:.*\t(\d+)$/m.exec(status)
        this.outside.set(Number(inside![1]), child)
        look(child)
      }
    }
    look(this.child.pid)
    const found = this.outside.get(pid)
    if (found === undefined) throw new Error(`no process ${pid} there`)
    return found
  }
  /** Another process with a place of its own. */
  fork(parent: Caller): Caller | number | typeof LEFT {
    const next = this.taken++
    if (next >= OBSERVER.process) return TOO_MANY
    const answer = this.call(parent, Own.FORK, next)
    if (typeof answer !== "bigint") return LEFT
    if (answer < 0) return Number(answer)
    // The parent can answer while the child still has fork's temporary signal mask.
    this.awaitReady(next)
    return { process: next, pid: Number(answer) }
  }
  /** Signals that ran a handler, a bit each. */
  handledBy(process: number): number {
    return new DataView(this.get(process, HANDLED_AT, 4).buffer).getInt32(0, true)
  }
  /** Whether it can make a call now: it is neither in one nor stopped. */
  isFree({ process, pid }: Caller): boolean {
    return !this.waiting.has(process) && !/^State:\tT/m.test(this.proc(pid, "status"))
  }
  /** Also when nobody has asked yet how it ended. */
  isOver(pid: number): boolean {
    return this.stateOf(pid, Sys.READ) === "over"
  }
  /** All that is in the folder of a process outside. */
  proc(pid: number, file: string): string {
    return readFileSync(`/proc/${this.outsideOf(pid)}/${file}`, "latin1")
  }
  /** The file that a link in that folder leads to. */
  statOf(pid: number, link: string): Stats {
    return statSync(`/proc/${this.outsideOf(pid)}/${link}`)
  }
  /** The name of an open file, in the words of the kernel. */
  targetOf(pid: number, fd: number): string {
    return readlinkSync(`/proc/${this.outsideOf(pid)}/fd/${fd}`)
  }
  descriptorsOf(pid: number): readonly number[] {
    return readdirSync(`/proc/${this.outsideOf(pid)}/fd`)
      .map(Number)
      .filter((fd) => fd < 1024)
      .toSorted((a, b) => a - b)
  }
}
