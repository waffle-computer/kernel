/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { admission } from "./admission-office.ts"
import {
  auditFiles,
  type Files,
  Condemned,
  type Kernel,
  type Question,
  type MountOptions,
  Volumes,
} from "../core.ts"
import { DASH, ENV, type ExitStatus, type Launch, run, sh } from "./driver.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { HostOptions } from "./options.ts"
import { join, Refusal, type WorkerSetup } from "./join.ts"
import { companion } from "./companion.ts"
import { compile } from "./compile.ts"
import type { Compiled } from "./program.ts"
import { SuspendHost } from "./suspend-host.ts"
import { SystemImage } from "../late/system-image.ts"

/** From the page. */
export type ToWorker =
  | { readonly setup: WorkerSetup }
  | { readonly compiled: Compiled }
  | { readonly shared: KnownMemory }
  | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | { readonly ready: true }
  /** It has other Web Locks than the page, so the page could not see that it lives. It does nothing. */
  | { readonly otherLocks: true }
  | { readonly compiled: Compiled }
  /** A process waits for something that the page has to bring. */
  | { readonly asked: Question }
  | { readonly shared: KnownMemory }
  | {
      readonly id: number
      readonly value?: unknown
      readonly error?: string
      readonly text?: string
    }

/** How this Worker compiles. A test may put something around it before the setup comes. */
export const own: { compile: HostOptions["compile"] } = {
  compile: (id, source, checked, signal) =>
    compile(id, source, { ...admission, outside: host.core !== undefined }, checked, signal),
}
let host: SuspendHost
let kernel: Kernel
let files: Files
let diagnostics = ""
const post = (message: FromWorker): void => postMessage(message)

/** Programs that other Workers compiled while this one was starting. */
const early: Compiled[] = []
const earlyMemories: KnownMemory[] = []
/** False when this Worker must not touch the tables. */
async function start(setup: WorkerSetup): Promise<boolean> {
  const { image, options, known, memories } = setup
  const joined = await join(setup)
  if (joined === Refusal.OtherLocks) post({ otherLocks: true })
  if (typeof joined === "string") return false
  ;({ kernel, files } = joined)
  const all: HostOptions = {
    ...options,
    ...own,
    companion,
    share: (compiled) => post({ compiled }),
    want: (asked) => post({ asked }),
    shareMemory: (shared) => post({ shared }),
    diagnostic: (text) => {
      diagnostics += text
      console.error(text)
    },
  }
  host = new SuspendHost(kernel, files, new SystemImage(image), all)
  for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
  for (const shared of memories.concat(earlyMemories.splice(0))) host.learnMemory(shared)
  return true
}

/** Run `dash` with these arguments, and show what it prints as it comes. */
async function stream(
  id: number,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>> = {},
): Promise<{ status: number; err: string }> {
  const text = new TextDecoder()
  let err = ""
  const exit = await run(host, {
    argv: [DASH].concat(args),
    env: { ...ENV, ...env },
    cwd,
    atOnce: true,
    stdout: (bytes) => post({ id, text: text.decode(bytes, { stream: true }) }),
    stderr: (bytes) => void (err += new TextDecoder().decode(bytes)),
  })
  return { status: statusOf(exit), err: err + diagnostics }
}
const statusOf = ({ code, signal }: ExitStatus): number => (signal ? 128 + signal : code)

export const running = (): {
  readonly host: SuspendHost
  readonly kernel: Kernel
  readonly files: Files
} => ({ host, kernel, files })
export const ops = {
  /** `more` can be another shell, directory or environment. */
  sh: (script: string, more?: Partial<Launch>) => sh(host, script, more),
  preload: (names: readonly string[]) => Promise.all(names.map((name) => host.preload(name))),
  put: async (path: string, bytes: ArrayLike<number>, mode?: number) =>
    files.put(path, Uint8Array.from(bytes), mode),
  /** A file whose contents the page brings when somebody wants them, and then these contents. */
  pend: (path: string, source: Int32Array, size: number, mode?: number) =>
    files.patient(() => files.pend(path, source, size, mode)),
  fillPending: (ino: number, source: Int32Array, bytes: Uint8Array) =>
    files.patient(() => files.fillContents(ino, source, bytes)),
  awaitNames: (path: string) => files.patient(() => files.awaitNames(path)),
  /** Put an empty volume in memory on a directory, and take it away with all that is in it. */
  mount: (path: string, options?: MountOptions) =>
    files.patient(() => new Volumes(files).mount(path, options)),
  unmount: (path: string) => files.patient(() => new Volumes(files).unmount(path)),
  counters: async () => ({ ...host.counters }),
  counts: async () => kernel.counts(),
  audit: async () => kernel.auditNow().concat(auditFiles(kernel, files)),
  describe: async () => `${host.describe()}${diagnostics}`,
  diagnostics: async () => diagnostics,
  memories: async () => host.slots.counts,
}
export type WorkerOps = typeof ops

async function serve(id: number, op: string, args: readonly unknown[]): Promise<void> {
  try {
    const value =
      op === "stream"
        ? await stream(id, ...(args as [string[], string, Record<string, string>?]))
        : await (ops[op as keyof WorkerOps] as (...args: unknown[]) => Promise<unknown>)(...args)
    post({ id, value })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  if ("setup" in data) {
    if (!(await start(data.setup))) return
    post({ ready: true })
    host.open()
    return
  }
  if ("id" in data) return serve(data.id, data.op, data.args)
  if ("shared" in data)
    return void (host ? host.learnMemory(data.shared) : earlyMemories.push(data.shared))
  if (host) host.learn(data.compiled)
  else early.push(data.compiled)
}
addEventListener("error", (event) => {
  // The page marked this Worker, so it touches nothing any more. Its end follows.
  if ((event as ErrorEvent).error instanceof Condemned) event.preventDefault()
})
// The page hears of errors but not of these, and would wait for ever for a Worker that failed while it started.
addEventListener("unhandledrejection", (event) => {
  event.preventDefault()
  reportError((event as PromiseRejectionEvent).reason)
})
