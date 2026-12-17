import { VfsRuntimeClient, type VfsConnection } from "../vfs/runtime-bridge.js"

/** Loaded with this fragment, the module runs the guest; loaded without, it only defines it. */
const GUEST_WRITER = "#guest-writer"
/** Files the guest writes in turn, over and over. */
const GUEST_FILES = 200
/** Each file's text: more than diskfs keeps inline, so every write reaches an extent. */
const GUEST_TEXT = "guest".repeat(8 * 1024)

const guestPath = (index: number) => `/guest-${index % GUEST_FILES}.txt`

/** The guest: write one file after another and report each write, until its Worker is stopped. */
function writeForever(connection: VfsConnection): void {
  const filesystem = new VfsRuntimeClient(connection)
  const bytes = new TextEncoder().encode(GUEST_TEXT)
  for (let index = 0; ; index++) {
    filesystem.writeFile(guestPath(index), bytes)
    globalThis.postMessage(index)
  }
}

if (import.meta.url.endsWith(GUEST_WRITER)) {
  globalThis.onmessage = ({ data }: MessageEvent<VfsConnection>) => writeForever(data)
}

interface GuestWriter {
  readonly firstFile: { readonly path: string; readonly text: string }
  /** Settles once the guest has finished `count` more writes. */
  writes(count: number): Promise<void>
  /** Stop the guest, and reject if it failed before now. */
  stop(): Promise<void>
}

/** Start a guest process in a Worker of its own that writes to `connection`'s filesystem. */
export function startGuestWriter(connection: VfsConnection): GuestWriter {
  const worker = new Worker(new URL(GUEST_WRITER, import.meta.url), { type: "module" })
  const failed = Promise.withResolvers<never>()
  void failed.promise.catch(() => {})
  // A stopped Worker can run on for a moment and fail on the filesystem its page then disposes.
  worker.onerror = (event) => {
    event.preventDefault()
    failed.reject(new Error(`Guest writer failed: ${event.message}`))
  }
  let written = 0
  let waiting: { readonly until: number; readonly resolve: () => void } | undefined
  worker.onmessage = () => {
    written += 1
    if (waiting && written >= waiting.until) waiting.resolve()
  }
  worker.postMessage(connection, [connection.port])
  return {
    firstFile: { path: guestPath(0), text: GUEST_TEXT },
    writes(count) {
      const reached = Promise.withResolvers<void>()
      waiting = { until: written + count, resolve: reached.resolve }
      return Promise.race([reached.promise, failed.promise])
    },
    stop() {
      worker.terminate()
      return Promise.race([failed.promise, Promise.resolve()])
    },
  }
}
