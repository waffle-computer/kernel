import { createRuntime, type Runtime } from "../../index.js"

type Session = "gpu" | "audio" | "media"

interface Outcome {
  readonly exit: unknown
  readonly stdout: readonly number[]
}

let runtime: Runtime
let holding: { readonly result: Promise<Outcome>; release(): void; kill(): Promise<void> }

async function sessionOptions(session: Session | undefined) {
  if (session === "gpu")
    return { graphics: (await runtime.display()).createGraphicsSession(() => {}) }
  if (session === "audio")
    return { audio: (await runtime.audio()).createAudioSession({ playback: true }) }
  if (session === "media") return { media: (await runtime.media()).createMediaSession() }
  return {}
}

const bytesOf = (stdout: Uint8Array) => Array.from(stdout)

async function install(names: readonly string[]): Promise<void> {
  runtime = createRuntime({ filesystem: { storage: "memory" } })
  for (const program of names) {
    const response = await fetch(new URL(`${program}.wasm`, location.href))
    const bytes = new Uint8Array(await response.arrayBuffer())
    await runtime.filesystem.writeFile(`/${program}`, bytes, { mode: 0o755 })
  }
}

async function run(program: string, session?: Session): Promise<Outcome> {
  const command = runtime.spawn(`/${program}`, [], await sessionOptions(session))
  const { exit, stdout } = await command.result
  return { exit, stdout: bytesOf(stdout.bytes) }
}

/** Start a program whose input stays open until `finish`. Resolves at once. */
async function start(program: string, session?: Session): Promise<void> {
  const input = new TransformStream<Uint8Array, Uint8Array>()
  const command = runtime.spawn(`/${program}`, [], {
    ...(await sessionOptions(session)),
    stdin: input.readable,
  })
  holding = {
    result: command.result.then(({ exit, stdout }) => ({ exit, stdout: bytesOf(stdout.bytes) })),
    release: () => void input.writable.close().catch(() => {}),
    kill: () => command.signal(9),
  }
}

async function finish(kill: boolean): Promise<Outcome> {
  if (kill) await holding.kill()
  else holding.release()
  return holding.result
}

/** The number of page charges of exactly `length` bytes. */
function charges(length: number): number {
  return runtime.sharedMemory
    .snapshot()
    .holders.filter(({ declaredBytes }) => declaredBytes === length).length
}

const consumer = { install, run, start, finish, charges, dispose: () => runtime.dispose() }
export type DeviceFilesConsumer = typeof consumer
Object.assign(globalThis, { deviceFiles: consumer })
