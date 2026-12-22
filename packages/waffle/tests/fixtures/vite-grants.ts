import type { AudioSession, Runtime } from "../../index.js"

async function install(runtime: Runtime, name: string) {
  const response = await fetch(new URL(name + ".wasm", location.href))
  const bytes = new Uint8Array(await response.arrayBuffer())
  await runtime.filesystem.writeFile("/" + name, bytes, { mode: 0o755 })
}

async function expectSuccess(name: string, command: ReturnType<Runtime["spawn"]>) {
  const { exit } = await command.result
  if (exit?.kind !== "exited" || exit.code !== 0)
    throw new Error(`${name} command failed: ${JSON.stringify(exit)}`)
}

async function holdStreams(runtime: Runtime, audio: AudioSession) {
  let release!: () => void
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => controller.close()
    },
  })
  const holding = Promise.withResolvers<void>()
  const command = runtime.spawn("/holder", [], {
    audio,
    stdin,
    stdout: {
      onChunk: () => {
        holding.resolve()
      },
    },
  })
  const failed = command.result.then(({ exit }) => {
    throw new Error(`holder ended early: ${JSON.stringify(exit)}`)
  })
  await Promise.race([holding.promise, failed])
  failed.catch(() => {})
  return { command, release }
}

/** Two processes take all 16 playback streams. A third still starts, and only its open fails. */
async function checkStreamLimit(runtime: Runtime) {
  for (const name of ["holder", "refused", "player"]) await install(runtime, name)
  const audio = (await runtime.audio()).createAudioSession({
    playback: true,
    maxPlaybackStreams: 8,
    slotBytes: 16 * 1024,
  })
  const holders = [await holdStreams(runtime, audio), await holdStreams(runtime, audio)]
  await expectSuccess("refused", runtime.spawn("/refused", [], { audio }))
  for (const { release } of holders) release()
  for (const { command } of holders) await expectSuccess("holder", command)
  await expectSuccess("player", runtime.spawn("/player", [], { audio }))
  audio.dispose()
}

/** @browserEntry Exercise both services through the installed package's public command API. */
export async function runHardwareCommands(runtime: Runtime) {
  const audio = await runtime.audio()
  const media = await runtime.media()
  const sessions = {
    audio: audio.createAudioSession({ playback: true }),
    media: media.createMediaSession(),
  }
  const before = runtime.sharedMemory.snapshot().debtBytes
  try {
    for (const name of ["private", "threaded"]) {
      await install(runtime, name)
      await expectSuccess(name, runtime.spawn("/" + name, [], sessions))
    }
    await checkStreamLimit(runtime)
    if (!media.workerStarted) throw new Error("Media Worker never started")
    const debt = runtime.sharedMemory.snapshot().debtBytes - before
    if (debt !== 0) throw new Error(`Hardware commands retained ${debt} bytes of debt`)
    return { state: audio.state, media: media.workerStarted, debt }
  } finally {
    sessions.audio.dispose()
    sessions.media.dispose()
  }
}
