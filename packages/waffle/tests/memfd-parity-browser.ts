import { createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import {
  decodeMemfdReceiverFrame,
  openLocalServiceSession,
} from "./fixtures/local-listener-session.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

interface MemfdParityBrowserReport {
  readonly parityExitCode: number
  readonly hostReadlink: string
  readonly hostBody: string
  readonly defaultReadlink: string
  readonly defaultBody: string
}

async function runHostMemfdCase(
  runtime: ReturnType<typeof createRuntime>,
  payloadText: string,
  options?: { readonly name?: string },
): Promise<{ readonly readlink: string; readonly body: string }> {
  const session = await openLocalServiceSession(runtime)
  const { listener, nextEvent } = session
  try {
    const handle = await listener.createMemfd(enc.encode(payloadText), options)
    const guestPromise = runtime.run("/usr/bin/host-memfd-receiver", [], { deadlineMs: 30000 })
    const accepted = await nextEvent()
    if (accepted.op !== "accepted") throw new Error(`Expected accepted, got ${accepted.op}`)
    listener.port.postMessage({
      op: "send",
      id: 1,
      client: accepted.client,
      data: Uint8Array.of(1),
      handles: [handle],
    })
    const sent = await nextEvent()
    if (sent.op !== "reply" || sent.errno !== 0) {
      throw new Error(`Expected send ok, got ${JSON.stringify(sent)}`)
    }
    await listener.release(handle)
    const res = await guestPromise
    if (res.exit?.kind !== "exited" || res.exit.code !== 0) {
      throw new Error(`host-memfd-receiver failed: ${JSON.stringify(res.exit)}`)
    }
    const frame = decodeMemfdReceiverFrame(res.stdout.bytes)
    return { readlink: frame.readlink, body: dec.decode(frame.body) }
  } finally {
    await session.close()
  }
}

/**
 * @browserEntry Exercises Slice S1 `memfd` parity and `RuntimeLocalListener.createMemfd` inside
 * real browser Workers across Chromium, Firefox, and WebKit.
 */
export async function runMemfdParityBrowser(
  parityBytes: Uint8Array,
  receiverBytes: Uint8Array,
): Promise<MemfdParityBrowserReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  })
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "memfd-parity-browser",
        programs: [
          { path: "/usr/bin/memfd-parity", source: async () => parityBytes },
          { path: "/usr/bin/host-memfd-receiver", source: async () => receiverBytes },
        ],
      }),
    ])

    const parityRes = await runtime.run("/usr/bin/memfd-parity", [], { deadlineMs: 30000 })
    const parityExitCode = parityRes.exit?.kind === "exited" ? parityRes.exit.code : -1

    const host = await runHostMemfdCase(runtime, "browser-keymap-data", { name: "xkb-keymap" })
    const def = await runHostMemfdCase(runtime, "browser-default-data")

    return {
      parityExitCode,
      hostReadlink: host.readlink,
      hostBody: host.body,
      defaultReadlink: def.readlink,
      defaultBody: def.body,
    }
  } finally {
    await runtime.dispose()
  }
}
