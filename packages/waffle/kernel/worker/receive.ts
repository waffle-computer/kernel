/// <reference lib="webworker" />
/** A Worker that runs programs. */
import { workerBuffers } from "../shared-memory/delivery/worker.ts"
import { admissionBy } from "./admission/office.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { FromWorker, ToWorker } from "./messages.ts"
import type { HostOptions } from "./options.ts"
import { loadGraphicsWith } from "../graphics/imports.ts"
import { page } from "../graphics/questions.ts"
import { type Bind, join, Refusal, type WorkerSetup } from "./start/join.ts"
import { compileStream } from "./prepare/stream.ts"
import { KeptText } from "./kept-text.ts"
import { hearAnswer } from "./start/seen.ts"
import { companion } from "./companion.ts"
import { type Admission, compile } from "./compile.ts"
import { tellFailures } from "./failures.ts"
import { takeForkFile } from "./fork-files.ts"
import type { Compiled, CompiledFile } from "./program.ts"
import { SuspendHost } from "./suspend-host.ts"
import { mappedWorker } from "../mapped.ts"
import { fillWaiting } from "../late/filled.ts"
import { SystemImage } from "../late/system-image.ts"
import { RuntimeFileError } from "../../core/control/runtime-file-error.ts"
import { exchangeLoader } from "../shared-memory/exchange/loader.ts"
import { unloadedOf } from "../shared-memory/exchange/unloaded.ts"

/**
 * How this Worker compiles, and where it finds programs beside the store. A test may put something around the first before the setup
 * comes, and whoever loads this module sets the second.
 */
loadGraphicsWith(() => import("../graphics/calls.ts"))
tellFailures()
export function workerWith(build: Bind) {
  const own: { compile: HostOptions["compile"]; elsewhere?: HostOptions["elsewhere"] } = {
    compile: (id, source, checked, signal) => compile(id, source, admission, checked, signal),
  }
  let host: SuspendHost
  let admission: Admission
  const diagnostics = new KeptText()
  const post = (message: FromWorker): void => postMessage(message)

  /** Programs that other Workers compiled while this one was starting. */
  const early: Compiled[] = []
  const earlyFiles: CompiledFile[] = []
  const earlyMemories: KnownMemory[] = []
  /** False when this Worker must not touch the tables. */
  async function start(setup: WorkerSetup): Promise<boolean> {
    const { image, options, known, knownFiles, memories } = setup
    const joined = await join(setup, build)
    if (joined === Refusal.OtherBuild) post({ otherBuild: true })
    if (typeof joined === "string") return false
    admission = admissionBy(setup.admission)
    const bring = exchangeLoader(setup.folder)
    /** The program only gets `EIO`, and whoever builds the site has to hear which file isn't there. */
    const load = () =>
      bring().catch((error: unknown) => {
        if (error instanceof RuntimeFileError) post({ unloaded: unloadedOf(error) })
        throw error
      })
    const all: HostOptions = {
      ...options,
      ...own,
      companion,
      mappings: (worker) => mappedWorker(worker.core, worker, load),
      share: (compiled, bytes) => post({ compiled, bytes }),
      shareFile: (compiledFile) => post({ compiledFile }),
      want: (asked) => post({ asked }),
      shareMemory: (shared) => post({ shared }),
      diagnostic: (text) => {
        diagnostics.add(text)
        console.error(text)
      },
      complain: (problem) => post({ problem }),
    }
    host = new SuspendHost(joined, new SystemImage(image), all)
    for (const compiled of known.concat(early.splice(0))) host.learn(compiled)
    for (const file of knownFiles.concat(earlyFiles.splice(0))) host.learnFile(file)
    for (const shared of memories.concat(earlyMemories.splice(0))) host.learnMemory(shared)
    return true
  }

  /** The test Worker adds operations that run on this host. */
  const running = () => ({ host, kernel: host.kernel, files: host.files, diagnostics })

  const ops = {
    compileStream,
    fillPending: (row: number, source: Int32Array, bytes: Uint8Array) =>
      fillWaiting(host.core, host.files, row, source, bytes),
    compileAhead: (program: string | number) =>
      typeof program === "number" ? host.preload(program) : host.compileAhead(program),
  }

  async function serve(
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
  const receive = async ({ data }: MessageEvent<ToWorker>) => {
    if ("setup" in data) {
      if (!(await start(data.setup))) return
      post({ ready: true })
      host.open()
      return
    }
    if ("home" in data || "forgetPart" in data || "answeredPart" in data)
      return workerBuffers(host.core).receive(data)
    if ("goAhead" in data) return hearAnswer(data)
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
  return { own, receive, ops, running, serve }
}
