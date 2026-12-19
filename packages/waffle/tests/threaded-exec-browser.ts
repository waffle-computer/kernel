import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  execProgress,
  execSuccessor,
  successorCode,
  successorEntered,
  successorPath,
  threadExec,
} from "./fixtures/thread-exec.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { check, deadline, until } from "./threads-runtime-regression-controls.js"

const source = "/bin/threaded"

function word(memory: WebAssembly.Memory, address: number) {
  return Atomics.load(new Int32Array(memory.buffer), address / Int32Array.BYTES_PER_ELEMENT)
}

function progress(images: ThreadImageWorkers) {
  const [main, successor] = images.memories
  if (!main) return "before first image bootstrap"
  if (!word(main, execProgress.mainEntered)) return "waiting for main guest entry"
  const spawned = word(main, execProgress.spawnResult)
  if (spawned < 0) return `thread-spawn refused with errno ${-spawned}`
  if (!spawned) return "waiting for thread-spawn to return"
  if (!word(main, execProgress.siblingEntered)) return "waiting for sibling guest entry"
  if (!word(main, execProgress.requesting)) return "waiting for exec request"
  if (!successor) return "exec requested, waiting for successor bootstrap"
  if (!word(successor, successorEntered)) return "waiting for successor guest entry"
  return "successor entered, waiting for command result"
}

/** One allowance per engine. Only installation and startup spend it. */
export class ExecSetup {
  #remainingMs = 60_000

  async wait(work: Promise<unknown>, label: string, start: number) {
    const expires = start + this.#remainingMs
    await deadline(work, label, Math.ceil(expires - performance.now()))
    this.#remainingMs = expires - performance.now()
    check(this.#remainingMs >= 0, label)
  }

  async result<T>(images: ThreadImageWorkers, variant: string, spawn: () => Promise<T>) {
    // onMemory runs just before posting the first image. Guest entry can still hang.
    const posting = Promise.withResolvers<void>()
    images.onMemory = () => posting.resolve()
    try {
      const start = performance.now()
      const result = spawn()
      await this.wait(
        Promise.race([posting.promise, result]),
        `${variant}: setup before first image bootstrap`,
        start,
      )
      return deadline(result, () => `${variant}: ${progress(images)}`)
    } finally {
      delete images.onMemory
    }
  }
}

async function install(
  runtime: ReturnType<typeof createThreadRuntime>,
  secondary: boolean,
  raw: boolean,
) {
  const programs = [
    { path: source, source: async () => threadExec(secondary) },
    { path: successorPath, source: async () => execSuccessor() },
  ]
  if (!raw) {
    await installPrograms(runtime, [defineProgramPackage({ name: "threaded-exec", programs })])
    return
  }
  for (const program of programs)
    await runtime.filesystem.writeFile(program.path, await program.source(), { mode: 0o755 })
}

export async function runVariant(
  setup: ExecSetup,
  secondary: boolean,
  raw: boolean,
  local = false,
  images = new ThreadImageWorkers(),
) {
  const variant = `threaded exec (${secondary ? "secondary" : "main"}, ${raw ? "raw" : "installed"})`
  const restore = images.install()
  const errors: string[] = []
  let runtime: ReturnType<typeof createThreadRuntime> | undefined
  let failure: unknown
  try {
    const start = performance.now()
    const host = createThreadRuntime(local, errors)
    runtime = host
    const earlier = new Set(host.sharedMemory.snapshot().sharedGuests.map(({ id }) => id))
    const backings = () =>
      host.sharedMemory.snapshot().sharedGuests.filter(({ id }) => !earlier.has(id))
    await setup.wait(install(host, secondary, raw), `${variant}: program installation`, start)
    const { exit, stderr } = await setup.result(
      images,
      variant,
      () => host.spawn(source, []).result,
    )
    check(
      exit?.kind === "exited" && exit.code === successorCode,
      JSON.stringify({
        variant,
        progress: progress(images),
        exit,
        stderr,
        errors,
        workers: images.images.size,
        started: images.started.size,
      }),
    )
    check(
      images.started.size === 1 && images.images.size === 3,
      `${variant}: expected one sibling and one successor`,
    )
    await until(
      () => backings().length === 2 && backings().every(({ fence }) => fence === "passed"),
      `${variant}: waiting for both image fences`,
    )
    check(
      Array.from(images.images).every((image) => images.stopped.has(image)),
      `${variant}: Worker survived exec`,
    )
    check(errors.length === 0, errors.join("\n"))
    return { secondary, raw, code: exit.code, images: images.images.size }
  } catch (error) {
    failure = error
    throw error
  } finally {
    restore()
    await runtime?.dispose().catch((cleanup: unknown) => {
      if (failure === undefined) throw cleanup
      const failures = [failure, cleanup]
      throw new AggregateError(failures, failures.map(String).join("\n"))
    })
  }
}

/** @browserEntry */
export async function runThreadedExec() {
  const setup = new ExecSetup()
  const results = []
  for (const secondary of [false, true]) {
    results.push(await runVariant(setup, secondary, false))
    results.push(await runVariant(setup, secondary, true))
  }
  return results
}
