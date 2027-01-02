import { type PageInRust } from "../../core.ts"
import { DISK_OWNER, LANES } from "../../tables/layout.ts"
import { Head } from "../../tables/store.ts"
import type { System } from "../../page/system.ts"
import type { FromDisk, ToDisk } from "./disk.ts"
import type { FromPage, Recipient } from "./mail.ts"
import { PageBuffers } from "./page.ts"

/** Use the system's live roster. In particular, neither a starting Worker nor
 * the one being buried under its old number may acquire delivery rights. */
export function systemBuffers(system: System, page: PageInRust, over: AbortSignal): PageBuffers {
  const { options, remotes, kernel, disk } = system
  const { volume, counted, onError = console.error } = options
  const mounted = volume && disk ? diskTarget(disk, volume) : undefined
  const buffers = new PageBuffers(page, counted?.ledger, {
    *all() {
      for (const remote of remotes.values()) if (remote.works) yield remote
      if (mounted && !system.loss) yield mounted
    },
    current(target) {
      if (target === mounted) return !system.loss
      const remote = remotes.get(target.number)
      return remote === target && remote.works
    },
    wake(number) {
      if (number === LANES) kernel.wakeWorker(number)
      if (number === DISK_OWNER) wakeDisk(system.files.w)
    },
    failed: onError,
  })
  if (mounted && disk) {
    const hear = ({ data }: MessageEvent<FromDisk>): void => {
      if ("bufferNews" in data && data.volume === volume) buffers.receive(mounted, data.bufferNews)
    }
    disk.addEventListener("message", hear, { signal: over })
  }
  return buffers
}

/** Always after the post. A disk Worker that read this word before it looked for messages then doesn't go to sleep. */
export function wakeDisk(w: Int32Array): void {
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
}

function diskTarget(disk: Worker, volume: string): Recipient {
  const postMessage = (bufferMail: FromPage): void =>
    disk.postMessage({ volume, bufferMail } satisfies ToDisk)
  return { number: DISK_OWNER, worker: { postMessage } }
}
