import { createMediaOwner } from "../../../browser/media/owner.js"
import { prepareMedia } from "../../../browser/media/prepare-media.js"
import { MEDIA_ERRNO } from "../../../browser/media/protocol.js"
import { buildMediaImportingWasm } from "../../helpers/media-wasm.js"

function runGuestWorker(
  guestWorkerUrl: string,
  connection: ReturnType<ReturnType<typeof createMediaOwner>["media"]["grant"]>["connection"],
  mode: "main" | "strip",
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(guestWorkerUrl, { type: "module" })
    worker.onmessage = (event) => {
      worker.terminate()
      const data = event.data as Record<string, unknown>
      if (!data.ok) {
        const message = typeof data.error === "string" ? data.error : "Guest media worker failed"
        reject(new Error(message))
      } else resolve(data)
    }
    worker.onerror = (error) => {
      worker.terminate()
      const message = error instanceof ErrorEvent ? error.message : "unknown worker error"
      reject(new Error(`Guest media worker error: ${message}`))
    }
    worker.postMessage({ connection, mode }, [connection.port])
  })
}

/** @browserEntry */
export async function runMediaBrowserTest(serviceWorkerUrl: string, guestWorkerUrl: string) {
  const owner = createMediaOwner(() => {}, { worker: serviceWorkerUrl })
  try {
    // 1. Ungranted prepareMedia returns -ENODEV and spawns ZERO Workers!
    const module = await WebAssembly.compile(buildMediaImportingWasm())
    const memory = new WebAssembly.Memory({ initial: 1 })
    const absent = await prepareMedia(
      { module },
      () => memory,
      () => {},
    )
    if (!absent) throw new Error("Expected ABSENT_REGISTRY guest for ungranted module")
    const absentImports = absent.imports.runtime_media as Record<
      string,
      (...args: never[]) => number
    >
    const ungrantedErrno = absentImports.open!(0 as never, 0 as never)
    if (ungrantedErrno !== MEDIA_ERRNO.nodev)
      throw new Error(
        `Expected -ENODEV (${MEDIA_ERRNO.nodev}) on ungranted open, got ${ungrantedErrno}`,
      )
    if (owner.media.workerStarted) throw new Error("Media worker must not start on ungranted open")
    absent.dispose()

    // 2. Main granted connection: bogus codec -ENOTSUP + Opus audio roundtrip + video roundtrip (where supported).
    const mainGrant = owner.media.grant()
    const mainResult = await runGuestWorker(guestWorkerUrl, mainGrant.connection, "main")
    mainGrant.dispose()
    await mainGrant.retired()

    // 3. Deliberately small downloadArena (16 KiB data) to prove strip-based READ_FRAME (rect) readback.
    const smallArenaBytes = 2112 + 16384
    const stripGrant = owner.media.grant({
      allowSmallTestArena: true,
      downloadArenaBytes: smallArenaBytes,
    })
    const stripResult = await runGuestWorker(guestWorkerUrl, stripGrant.connection, "strip")
    stripGrant.dispose()
    await stripGrant.retired()

    await owner.dispose()
    if (owner.retained()) throw new Error("Media owner reported retained after healthy dispose")

    return {
      status: "passed",
      ungrantedErrno,
      mainResult,
      stripResult,
    }
  } finally {
    await owner.dispose().catch(() => {})
  }
}
