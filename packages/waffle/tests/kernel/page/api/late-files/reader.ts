/** A runtime with a program that reads files. As a real one, it asks the page for what comes later, and waits. */
import { expect, spyOn } from "bun:test"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { sourceOf, hexOf } from "../../../../../kernel/late/source.ts"
import { Places } from "../../../../../kernel/page/own/late/places.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { PendingIdentity, PendingOptions } from "../../../../../kernel/page/types/pending.ts"
import type { FileStage, RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import type { Runtime } from "../../../../../runtime.ts"
import {
  type Files,
  newStat,
  OpenFlag,
  PAGE_OWNER,
  type Question,
  ROOT_INO,
  type StoreStat,
  StoreErrno,
  USER,
} from "../../../core.ts"
import { newWorker } from "../../../world.ts"
import { type FakeProgram, type Made, makeRuntime } from "../fake-worker.ts"

/** The page and the Worker of `makeRuntime` have the numbers before it. */
const PROGRAM_OWNER = 5
const PROGRAM = "/bin/files"
const PATIENCE_MS = 10_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const What = {
  CAT: "cat",
  STAT: "stat",
  EMPTY: "empty",
  /** Holds the file with `O_PATH`, and wants its contents only when the name is gone. */
  HOLD: "hold",
} as const
type What = (typeof What)[keyof typeof What]

export interface Reader extends Pick<Made, "pending" | "worker"> {
  /** How many files the page has open for itself. Those of programs that never came to their end stay in the tables. */
  readonly open: () => number
  readonly runtime: Runtime
  readonly filesystem: Runtime["filesystem"]
  /** As programs have them. */
  readonly files: Files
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
  const own = Promise.withResolvers<Files>()
  const work = async (program: FakeProgram): Promise<number> => {
    const [, what, path] = program.argv
    const answer = await play({ files: await own.promise, program, asked }, what as What, path!)
    if (typeof answer === "number") return -answer
    await program.write(1, answer)
    return 0
  }
  const asked: Question[] = []
  const all = makeRuntime({ [PROGRAM]: work }, {}, async (memory, at) => {
    const { files } = newWorker(memory, at, PROGRAM_OWNER, [])
    files.questions.tell = (question) => {
      asked.push(question)
      queueMicrotask(() => all.pending.ask(question))
    }
    own.resolve(files)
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
  const open = (): number => all.files.orphansOf(PAGE_OWNER).length
  const reader = {
    runtime,
    filesystem,
    pending,
    worker,
    open,
    lookNoMore,
    files: await own.promise,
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
  readonly files: Files
  readonly program: FakeProgram
  readonly asked: readonly Question[]
}
/** Does it again after each answer of the page, and sleeps until then, as a program's call does. */
async function until({ files, program, asked }: Player, work: () => number): Promise<number> {
  const { slot } = program
  for (;;) {
    program.mustGoOn()
    files.waiter = slot
    files.actFor(USER, USER)
    const result = files.waited(work())
    if (result !== BLOCK) return result
    const question = asked.findLast((each) => each.slot === slot)
    while (question && files.questions.isOpen(question)) {
      await Bun.sleep(1)
      program.mustGoOn()
    }
  }
}
async function play(player: Player, what: What, path: string): Promise<string | number> {
  const { files } = player
  if (what === What.EMPTY)
    return until(player, () => close(files, files.open(ROOT_INO, path, EMPTYING, 0)))
  if (what === What.HOLD) return hold(player, path)
  const stat = newStat()
  const look = (): number => files.stat(ROOT_INO, path, true, stat)
  if (what === What.STAT) return (await until(player, look)) || `${stat.size}`
  const errno = await until(player, () => look() || contentsOf(player, stat))
  return errno || textIn(files, path, stat)
}
/** 0 when the file has them. */
const contentsOf = ({ files, program }: Player, { aux, row, source }: StoreStat): number =>
  aux === 0 ? 0 : files.askContents(program.slot, row, source.slice())
async function hold(player: Player, path: string): Promise<string | number> {
  const { files, program } = player
  const stat = newStat()
  const handle = await until(player, () => files.open(ROOT_INO, path, OpenFlag.PATH, 0))
  if (handle < 0) return handle
  try {
    while (files.fstat(handle, stat) === 0 && stat.nlink > 0) {
      program.mustGoOn()
      await Bun.sleep(1)
    }
    const errno = await until(player, () => files.fstat(handle, stat) || contentsOf(player, stat))
    return errno || "read"
  } finally {
    files.close(handle)
  }
}
const EMPTYING = OpenFlag.WRITE | OpenFlag.TRUNC
const close = (files: Files, handle: number): number => (handle < 0 ? handle : files.close(handle))
function textIn(files: Files, path: string, { size }: StoreStat): string | number {
  const handle = files.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const bytes = new Uint8Array(size)
  files.read(handle, bytes, 0)
  files.close(handle)
  return decoder.decode(bytes)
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
