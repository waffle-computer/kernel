/** A runtime with a program that reads files. As a real one, it asks the page for what comes later, and waits. */
import { expect, spyOn } from "bun:test"
import { Open } from "../../../../../kernel/abi/wire.ts"
import { Making, type Order } from "../../../../../kernel/core/making.ts"
import { sourceOf, hexOf } from "../../../../../kernel/late/source.ts"
import { Places } from "../../../../../kernel/page/own/late/places.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { PendingIdentity, PendingOptions } from "../../../../../kernel/page/types/pending.ts"
import type { FileStage, RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { Access } from "../../../../../kernel/tables/layout.ts"
import type { Question } from "../../../../../kernel/worker/task/questions.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import type { Seen } from "../../../callers.ts"
import { Beside, isWaiting, type Someone } from "../../beside.ts"
import { type FakeProgram, type Made, makeRuntime } from "../fake-worker.ts"
import { pageHandles } from "./page-handles.ts"

const PROGRAM = "/bin/files"
const PATIENCE_MS = 10_000
/** By the descriptor of a file that has lost its name a program finds that file there. */
const PROCESSES: readonly Order[] = [
  { kind: Making.DIRECTORY, path: "/proc" },
  { kind: Making.MOUNT, path: "/proc", mode: 0o555, pages: 0, isComputed: true },
]
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const What = {
  CAT: "cat",
  STAT: "stat",
  EMPTY: "empty",
  /** Holds the file with `O_PATH`, and wants its contents only when the name is gone. */
  HOLD: "hold",
  /** As `CAT`, but looks again all the time, as after signals. So it goes on before the page has answered. */
  RESTLESS: "restless",
} as const
type What = (typeof What)[keyof typeof What]

export interface Reader extends Pick<Made, "pending" | "worker"> {
  /** How many files the page has open for itself. Those of programs that never came to their end stay in the tables. */
  readonly open: () => number
  readonly runtime: Runtime
  readonly filesystem: Runtime["filesystem"]
  /** Other programs, and root. */
  readonly beside: Beside
  readonly pageFiles: PageFiles
  /** What the program prints, or the name of its errno. A signal kills it. */
  readonly program: (what: What, path: string, signal?: AbortSignal) => Promise<string>
  /** From then on the page no longer looks after downloads now and then. */
  readonly lookNoMore: () => void
  /** How often programs have asked the page for something. */
  readonly questions: () => number
}

const made: Reader[] = []
/** Each file of tests calls this after each test. No runtime leaves a download or an open file. */
export async function endAll(): Promise<void> {
  for (const { runtime, pending, open } of made.splice(0)) {
    await runtime.dispose()
    for (let look = 0; look < 100 && pending.running > 0; look++) await Bun.sleep(1)
    expect([pending.running, open()]).toEqual([0, 0])
  }
}

export async function start(): Promise<Reader> {
  const own = Promise.withResolvers<Beside>()
  const work = async (program: FakeProgram): Promise<number> => {
    const [, what, path] = program.argv
    const beside = await own.promise
    const { questions } = beside.world.files
    const isOpen = (question: Question): boolean => questions.isOpen(question)
    // As a Worker does: the slot may have been that of a program that was killed while it waited.
    beside.world.files.greet(program.slot)
    const caller = beside.programIn(program.slot)
    const player = { caller, program, asked, isOpen }
    const answer = await play(player, what as What, path!)
    if (typeof answer === "number") return -answer
    await program.write(1, answer)
    return 0
  }
  const asked: Question[] = []
  const all = makeRuntime({ [PROGRAM]: work }, {}, async (memory, at) => {
    const beside = new Beside(memory, at)
    beside.make(PROCESSES)
    beside.onQuestion = (question) => {
      asked.push(question)
      queueMicrotask(() => all.pending.ask(question))
    }
    own.resolve(beside)
  })
  const { runtime, pending, worker } = all
  // As the system does now and then.
  const looking = setInterval(() => pending.look(), 5)
  const lookNoMore = (): void => clearInterval(looking)
  runtime.onDispose(lookNoMore)
  const program: Reader["program"] = async (what, path, signal) => {
    const command = runtime.spawn(PROGRAM, [what, path])
    signal?.addEventListener("abort", () => void command.kill())
    const { exit, stdout } = await command.result
    if (exit?.kind !== "exited") return "killed"
    return exit.code === 0 ? decoder.decode(stdout.bytes) : nameOf(exit.code)
  }
  const { filesystem } = runtime
  const open = (): number => pageHandles(all.files)
  const reader = {
    runtime,
    filesystem,
    pending,
    worker,
    open,
    lookNoMore,
    beside: await own.promise,
    pageFiles: all.files,
    program,
    questions: () => asked.length,
  }
  made.push(reader)
  await filesystem.ready()
  return reader
}
const nameOf = (errno: number): string =>
  Object.entries(StoreErrno).find(([, number]) => number === errno)?.[0] ?? `errno ${errno}`

interface Player {
  readonly caller: Someone
  readonly program: FakeProgram
  readonly asked: readonly Question[]
  /** Whether the page has still to answer it. */
  readonly isOpen: (question: Question) => boolean
}
const restless = (player: Player): Player => ({ ...player, isOpen: () => false })
/** Makes a call again after each answer of the page, and sleeps until then, as a program does. */
async function until<T>(player: Player, call: (caller: Someone) => T): Promise<T> {
  const { caller, program, asked, isOpen } = player
  for (;;) {
    program.mustGoOn()
    try {
      return call(caller)
    } catch (error) {
      if (!isWaiting(error)) throw error
    }
    const question = asked.findLast((each) => each.slot === program.slot)
    do {
      await Bun.sleep(1)
      program.mustGoOn()
    } while (question && isOpen(question))
  }
}
async function play(player: Player, what: What, path: string): Promise<string | number> {
  if (what === What.EMPTY)
    return closed(player, await until(player, (caller) => caller.open(path, EMPTYING)))
  if (what === What.HOLD) return hold(player, path)
  if (what === What.RESTLESS) return textIn(restless(player), path)
  if (what === What.STAT) {
    const seen = await until(player, (caller) => caller.stat(path))
    return typeof seen === "number" ? seen : `${seen.size}`
  }
  return textIn(player, path)
}
const EMPTYING = { how: Open.TRUNC, access: Access.Write }
const closed = ({ caller }: Player, fd: number): number => (fd < 0 ? fd : caller.close(fd))
const isNamed = (seen: Seen | number): boolean => typeof seen !== "number" && seen.nlink > 0
async function hold(player: Player, path: string): Promise<string | number> {
  const { caller, program } = player
  const fd = caller.open(path, { how: Open.PATH })
  if (fd < 0) return fd
  try {
    while (isNamed(caller.fstat(fd))) {
      program.mustGoOn()
      await Bun.sleep(1)
    }
    const text = await textIn(player, `/proc/self/fd/${fd}`)
    return typeof text === "number" ? text : "read"
  } finally {
    closed(player, fd)
  }
}
async function textIn(player: Player, path: string): Promise<string | number> {
  const fd = await until(player, (caller) => caller.open(path))
  if (fd < 0) return fd
  try {
    const seen = await until(player, (caller) => caller.fstat(fd))
    const bytes = new Uint8Array(typeof seen === "number" ? 0 : seen.size)
    const count = await until(player, (caller) => caller.readFrom(fd, bytes))
    return count < 0 ? count : decoder.decode(bytes)
  } finally {
    closed(player, fd)
  }
}

export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text)
export async function optionsFor(text: string, mode = 0o755): Promise<PendingOptions> {
  const bytes = bytesOf(text)
  return { mode, size: BigInt(bytes.length), sha256: hexOf(await sourceOf(bytes)) }
}
export async function stageOf(root: RootedFilesystem, text: string): Promise<FileStage> {
  const stage = await root.stageFile()
  await stage.write(bytesOf(text))
  await stage.finish()
  return stage
}
/** Fills it as a product does, which gives a stage back that was not used. */
export async function fill(
  root: RootedFilesystem,
  file: PendingIdentity,
  text: string,
  durability: "visible" | "durable" = "visible",
): Promise<void> {
  const stage = await stageOf(root, text)
  try {
    await root.fillPending(file, stage, { durability })
  } catch (error) {
    await stage.abort()
    throw error
  }
}
export async function soon(isTrue: () => boolean): Promise<void> {
  const end = performance.now() + PATIENCE_MS
  while (!isTrue()) {
    if (performance.now() > end) throw new Error("waited too long")
    await Bun.sleep(1)
  }
}
/** The page has looked where names may come, after all that was there when this was called. */
export async function looked(): Promise<void> {
  const looks = spyOn(Places.prototype, "look")
  try {
    await soon(() => looks.mock.results.length > 0)
    await looks.mock.results[0]!.value
  } finally {
    looks.mockRestore()
  }
}
export const forever = (): Promise<never> => new Promise(() => {})
