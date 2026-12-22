import { afterEach, expect, test } from "bun:test"
import { AudioContextStateName, AudioRevocationCell } from "../browser/audio/protocol.js"
import { GrantRevocation } from "../browser/display/protocol.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { hardwareGuest } from "./fixtures/hardware-guest.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { RuntimeQuotaHarness } from "./fixtures/main-spare-harness.js"
import { createRuntimeWith } from "../runtime.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)

function recordLaunches(images: ThreadImageWorkers, refuseMain: boolean) {
  const requests: RuntimeWorkerRequest[] = []
  images.intercept = (message, send) => {
    const request = (Array.isArray(message) ? message[0] : message) as RuntimeWorkerRequest
    if (request?.sharedMemory && request.threaded) {
      requests.push(request)
      if (refuseMain && !request.threadEntry) throw new Error("refused hardware bootstrap")
    }
    send()
  }
  images.install()
  return requests
}

function expectRevoked({ audio, media }: RuntimeWorkerRequest) {
  expect(Atomics.load(new Int32Array(audio!.revocation), AudioRevocationCell.FLAG)).toBe(
    AudioRevocationCell.REVOKED,
  )
  expect(Atomics.load(new Int32Array(media!.revocation), GrantRevocation.flag)).toBe(
    GrantRevocation.revoked,
  )
}

for (const refuseMain of [false, true]) {
  test(
    `Preview 1 grants follow the threaded image through ${refuseMain ? "post refusal" : "exit"}`,
    async () => {
      const program = new ThreadedProgram()
      const images = new ThreadImageWorkers()
      const requests = recordLaunches(images, refuseMain)
      const source = await hardwareGuest("", "", true)
      try {
        const runtime = await program.install(source, { filesystem: { storage: "memory" } })
        const mixer = await runtime.audio()
        const codecs = await runtime.media()
        const command = runtime.spawn("/bin/threaded", [], {
          audio: mixer.createAudioSession({ playback: true }),
          media: codecs.createMediaSession(),
        })
        const { exit } = await program.settled(command)
        expect(requests).toHaveLength(refuseMain ? 1 : 2)
        expectRevoked(requests[0]!)
        expect(mixer.state).toBe(AudioContextStateName.UNINITIALIZED)
        expect(codecs.workerStarted).toBe(false)
        expect(images.preloads.size).toBe(0)
        if (refuseMain) {
          expect(exit?.kind).toBe("start-failed")
          return
        }
        expect(exit?.code).toBe(0)
        const main = requests[0]!
        const sibling = requests[1]!
        expect(sibling.audio!.port).not.toBe(main.audio!.port)
        expect(sibling.audio!.slots).toBe(main.audio!.slots)
        expect(sibling.media!.port).not.toBe(main.media!.port)
        expect(sibling.media!.claimToken).not.toBe(main.media!.claimToken)
        expect(sibling.media!.shared).toBe(main.media!.shared)
        expectRevoked(sibling)
      } finally {
        await program.dispose()
      }
    },
    TEST_CAP_MS,
  )
}

function execCaller() {
  const executable = "/target"
  const request = JSON.stringify({ executable, argv: [executable], cwd: "/", fds: [], env: {} })
  return compileWat(
    "hardware-exec",
    `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 0) "${request.replaceAll('"', "\\22")}")
    (func (export "_start")
      (drop (call $exec (i32.const 0) (i32.const ${request.length})))
      unreachable))`,
  )
}

test.each([false, true])(
  "an exec target importing hardware can reuse the caller only without a grant, selected=%p",
  async (selected) => {
    const harness = new RuntimeQuotaHarness()
    harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      { mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await runtime.filesystem.writeFile("/caller", await execCaller(), { mode: 0o755 })
      await runtime.filesystem.writeFile("/target", await hardwareGuest("", ""), { mode: 0o755 })
      const media = selected ? (await runtime.media()).createMediaSession() : undefined
      const result = await runtime.spawn("/caller", [], { media }).result
      expect(result.exit).toMatchObject({ code: 0 })
      const workers = harness
        .countedWorkers("waffle-preview1")
        .filter(({ posted }) =>
          posted.some((post) => post && typeof post === "object" && "filesystem" in post),
        )
      expect(workers).toHaveLength(selected ? 2 : 1)
    } finally {
      await runtime.dispose()
    }
  },
  TEST_CAP_MS,
)
