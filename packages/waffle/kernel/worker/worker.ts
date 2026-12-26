/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { admissionBy } from "./admission/office.ts"
import {
  auditFiles,
  coreFrom,
  type Files,
  type Kernel,
  type MountOptions,
  Volumes,
} from "../core.ts"
import { DASH, ENV, type ExitStatus, type Launch, run, sh } from "./driver.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { FromWorker, ToWorker } from "./messages.ts"
import type { HostOptions } from "./options.ts"
import { loadGraphicsWith } from "../graphics/imports.ts"
import { page } from "../graphics/questions.ts"
import { join, Refusal, type WorkerSetup } from "./join.ts"
import { KeptText } from "./kept-text.ts"
import { companion } from "./companion.ts"
import { type Admission, compile } from "./compile.ts"
import { tellFailures } from "./failures.ts"
import { takeForkFile } from "./fork-files.ts"
import type { Compiled, CompiledFile } from "./program.ts"
import { SharedAllowance } from "./instances/shared-allowance.ts"
import { SuspendHost } from "./suspend-host.ts"
import { fillWaiting } from "../late/filled.ts"
import { SystemImage } from "../late/system-image.ts"

export type { FromWorker, ToWorker }

/**
 * How this Worker compiles, and where it finds programs beside the store. A test may put something around the first before the setup
 * comes, and whoever loads this module sets the second.
 */
export const own: { compile: HostOptions["compile"]; elsewhere?: HostOptions["elsewhere"] } = {
  compile: (id, source, checked, signal) => compile(id, source, admission, checked, signal),
}
loadGraphicsWith(() => import("../graphics/calls.ts"))
let host: SuspendHost
let admission: Admission
let kernel: Kernel
let files: Files
const diagnostics = new KeptText()
const post = (message: FromWorker): void => postMessage(message)

/** Programs that other Workers compiled while this one was starting. */
const early: Compiled[] = []
const earlyFiles: CompiledFile[] = []
const earlyMemories: KnownMemory[] = []
/** False when this Worker must not touch the tables. */
async function start(setup: WorkerSetup): Promise<boolean> {
  const { image, options, known, knownFiles, memories, allowance } = setup
  const joined = await join(setup)
  if (joined === Refusal.OtherBuild) post({ otherBuild: true })
  if (joined === Refusal.OtherLocks) post({ otherLocks: true })
  if (typeof joined === "string") return false
  ;({ kernel, files } = joined)
  admission = admissionBy(setup.admission)
  const all: HostOptions = {
    ...options,
    core: coreFrom(options.core),
    ...own,
    companion,
    share: (compiled) => post({ compiled }),
    shareFile: (compiledFile) => post({ compiledFile }),
    want: (asked) => post({ asked }),
    shareMemory: (shared) => post({ shared }),
    allowance: new SharedAllowance(allowance),
    diagnostic: (text) => {
      diagnostics.add(text)
      console.error(text)
    },
    complain: (problem) => post({ problem }),
  }
  host = new SuspendHost(kernel, files, new SystemImage(image), all)
  for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
  for (const file of knownFiles.concat(earlyFiles.splice(0))) host.learnFile(file)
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
  return { status: statusOf(exit), err: `${err}${diagnostics}` }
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
  put: async (path: string, bytes: ArrayLike<number>, mode?: number) =>
    files.put(path, Uint8Array.from(bytes), mode),
  /** A file whose contents the page brings when somebody wants them, and then these contents. */
  pend: (path: string, source: Int32Array, size: number, mode?: number) =>
    files.patient(() => files.pend(path, source, size, mode)),
  fillPending: (row: number, source: Int32Array, bytes: Uint8Array) =>
    fillWaiting(kernel, files, row, source, bytes),
  awaitNames: (path: string) => files.patient(() => files.awaitNames(path)),
  /** Put an empty volume in memory on a directory, and take it away with all that is in it. */
  mount: (path: string, options?: MountOptions) =>
    files.patient(() => new Volumes(files, host.core).mount(path, options)),
  unmount: (path: string) => files.patient(() => new Volumes(files, host.core).unmount(path)),
  compileAhead: (path: string) => host.compileAhead(path),
  counters: async () => ({ ...host.counters }),
  counts: async () => kernel.counts(),
  audit: async () => kernel.auditNow().concat(auditFiles(kernel, files)),
  describe: async () => `${host.describe()}${diagnostics}`,
  diagnostics: async () => `${diagnostics}`,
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
  if ("graphics" in data) return page.hear(data)
  if ("forkFile" in data) return takeForkFile(data)
  if ("shared" in data)
    return void (host ? host.learnMemory(data.shared) : earlyMemories.push(data.shared))
  if ("compiledFile" in data)
    return void (host ? host.learnFile(data.compiledFile) : earlyFiles.push(data.compiledFile))
  if (host) host.learn(data.compiled)
  else early.push(data.compiled)
}
tellFailures()
