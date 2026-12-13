import { type PythonPayloadOptions, stdlibFiles } from "./archive.ts"
import { ensureLive, PythonTree, type PythonPayloadRuntime } from "./hydration.ts"
import { Preparation } from "./preparation.ts"
import { checkDescriptor, type PythonStdlib } from "./stdlib-tar.ts"
export { PYTHON_ARGV0, type PythonStdlib } from "./stdlib-tar.ts"
export type { PythonPayloadOptions, PythonArchiveSource } from "./archive.ts"
export type { PythonPayloadRuntime, PythonPayloadFilesystem } from "./hydration.ts"

export function createPythonPayload(
  runtime: PythonPayloadRuntime,
  descriptor: PythonStdlib,
  options: PythonPayloadOptions = {},
) {
  checkDescriptor(descriptor)
  if (options.archive !== undefined && options.archiveUrl !== undefined)
    throw new TypeError("Choose archive or archiveUrl")
  return new PythonPayload(runtime, { ...descriptor }, options)
}

class PythonPayload {
  private readonly tree: PythonTree
  private readonly descriptor: PythonStdlib
  private readonly runtime: PythonPayloadRuntime
  private readonly options: PythonPayloadOptions
  private closed = false
  private active: Promise<Uint8Array> | undefined
  private preparation: Preparation | undefined
  private disposal: Promise<void> | undefined

  constructor(
    runtime: PythonPayloadRuntime,
    descriptor: PythonStdlib,
    options: PythonPayloadOptions,
  ) {
    this.runtime = runtime
    this.tree = new PythonTree(runtime)
    this.descriptor = descriptor
    this.options = options
  }

  private async populatePayload(attempt: Preparation) {
    ensureLive(this.runtime, attempt)
    const files = await stdlibFiles(this.options, this.descriptor, attempt)
    ensureLive(this.runtime, attempt)
    await this.tree.hydrate(files, attempt)
  }

  private async prepare(
    source: (signal: AbortSignal) => Promise<Uint8Array>,
    attempt: Preparation,
  ): Promise<Uint8Array> {
    const [interpreter, tree] = await Promise.allSettled([
      attempt.run(() => source(attempt.controller.signal)),
      attempt.run(() => this.populatePayload(attempt)),
    ])
    const errors = attempt.errors()
    if (
      !errors.length &&
      !this.closed &&
      !this.runtime.disposed &&
      interpreter.status === "fulfilled" &&
      tree.status === "fulfilled"
    )
      return interpreter.value
    if (!errors.length) errors.push(new Error("Python installation is disposed"))
    await this.tree.cleanup().catch((error: unknown) => errors.push(error))
    if (errors.length === 1) throw errors[0]
    throw new AggregateError(errors, "Python preparation failed")
  }

  load(source: (signal: AbortSignal) => Promise<Uint8Array>): Promise<Uint8Array> {
    if (this.closed || this.runtime.disposed)
      return Promise.reject(new Error("Python installation is disposed"))
    if (this.active) return this.active
    const preparation = new Preparation()
    this.preparation = preparation
    const attempt = this.prepare(source, preparation)
    this.active = attempt
    const clear = () => {
      if (this.active !== attempt) return
      this.active = undefined
      this.preparation = undefined
    }
    void attempt.then(() => {
      this.preparation = undefined
    }, clear)
    return attempt
  }

  dispose(): Promise<void> {
    this.closed = true
    this.preparation?.stop(new Error("Python installation is disposed"))
    this.disposal ??= this.finishDisposal().catch((error: unknown) => {
      this.disposal = undefined
      throw error
    })
    return this.disposal
  }

  private async finishDisposal(): Promise<void> {
    await this.active?.catch(() => {})
    this.active = undefined
    await this.tree.cleanup()
  }
}
