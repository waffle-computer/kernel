/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { workerBuffers } from "../shared-memory/delivery/worker.ts"
import { admissionBy } from "./admission/office.ts"
import { coreFrom, type Files, type Kernel } from "../core.ts"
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
import { SuspendHost } from "./suspend-host.ts"
import { fillWaiting } from "../late/filled.ts"
import { SystemImage } from "../late/system-image.ts"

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
  const { image, options, known, knownFiles, memories } = setup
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

/** The test Worker adds operations that run on this host. */
export const running = (): {
  readonly host: SuspendHost
  readonly kernel: Kernel
  readonly files: Files
  readonly diagnostics: KeptText
} => ({ host, kernel, files, diagnostics })

export const ops = {
  fillPending: (row: number, source: Int32Array, bytes: Uint8Array) =>
    fillWaiting(kernel, files, row, source, bytes),
  compileAhead: (path: string) => host.compileAhead(path),
}

export async function serve(
  id: number,
  operation: (...args: never[]) => unknown,
  args: readonly unknown[],
): Promise<void> {
  try {
    const value = await operation(...(args as never[]))
    post({ id, value })
  } catch (error) {
    post({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
export const receive = async ({ data }: MessageEvent<ToWorker>) => {
  if ("setup" in data) {
    if (!(await start(data.setup))) return
    post({ ready: true })
    host.open()
    return
  }
  if ("home" in data || "forgetPart" in data || "answeredPart" in data)
    return host.core && workerBuffers(host.core).receive(data)
  if ("id" in data) return serve(data.id, ops[data.op as keyof typeof ops], data.args)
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
