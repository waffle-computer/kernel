import { PipeDirection } from "../../core/slot-kind.js"
import { PipeController, PipePublicationRegistry } from "../../proc/pipes.js"

export const Readers = {
  Direct: "direct",
  AfterChildExit: "relay",
  Registered: "registered",
  Shell: "shellHandoff",
  Competing: "competing",
} as const
export type Readers = (typeof Readers)[keyof typeof Readers]

const Process = { Reader: 1, Writer: 2, Shell: 3, Peer: 4 } as const

/** The standalone controls keep the original benchmark's two process histories.
 * All Workers in a registered workload share the same process table. */
export function benchmarkPipes(mode: Readers, manual = false) {
  const standalone = mode === Readers.Direct || mode === Readers.AfterChildExit
  const registry = standalone ? undefined : new PipePublicationRegistry()
  for (const pid of Object.values(Process)) registry?.registerProcess(pid)
  const controllers: PipeController[] = []
  function open(reverse = false) {
    const controller = new PipeController({ registry, ...(manual ? { relay: "manual" } : {}) })
    controllers.push(controller)
    const readerPid = reverse ? Process.Writer : Process.Reader
    const writerPid = reverse ? Process.Reader : Process.Writer
    const shell = mode === Readers.Shell
    const first = controller.retain(shell ? Process.Shell : readerPid, PipeDirection.READ)
    const output = controller.retain(shell ? Process.Shell : writerPid, PipeDirection.WRITE)
    const writer = shell ? output.forProcess(writerPid) : output
    if (shell) output.close()
    const reader = shell ? first.forProcess(readerPid) : first
    if (shell) first.close()
    if (mode === Readers.AfterChildExit) first.forProcess(Process.Peer).close()
    const readers = [reader]
    if (mode === Readers.Competing) readers.push(reader.forProcess(Process.Peer))
    return { controller, reader, readers, writer }
  }
  function dispose() {
    for (const controller of controllers) controller.dispose()
  }
  return { open, dispose }
}

export function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}
