import type { Runtime } from "../../index.js"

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
      const response = await fetch(new URL(name + ".wasm", location.href))
      const bytes = new Uint8Array(await response.arrayBuffer())
      await runtime.filesystem.writeFile("/" + name, bytes, { mode: 0o755 })
      const result = await runtime.spawn("/" + name, [], sessions).result
      if (result.exit?.kind !== "exited" || result.exit.code !== 0)
        throw new Error(`${name} hardware command failed: ${JSON.stringify(result.exit)}`)
    }
    if (!media.workerStarted) throw new Error("Media Worker never started")
    const debt = runtime.sharedMemory.snapshot().debtBytes - before
    if (debt !== 0) throw new Error(`Hardware commands retained ${debt} bytes of debt`)
    return { state: audio.state, media: media.workerStarted, debt }
  } finally {
    sessions.audio.dispose()
    sessions.media.dispose()
  }
}
