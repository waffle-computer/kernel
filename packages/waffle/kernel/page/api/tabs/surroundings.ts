/** What a tab needs of its page and of the browser to share a workspace. A test plays both. */
import type { RuntimeAvailability } from "../../../../core/control/page-owner.ts"
import { BroadcastChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import { isVolumeTaken, whenVolumeFree } from "../../../../store/disk/disk-watch.ts"
import { StorageUnavailableError } from "../../../../vfs/runtime-error.ts"
import { runtimeAvailability } from "../life/page-owner.ts"
import { type PageView, pageView } from "../life/parking.ts"
import { hearOfVolume, type VolumeNews } from "../life/volume-news.ts"
import { channelName, type Message, REVISION } from "./messages.ts"

/** Whoever leads a workspace has the lock of its volume. The browser gives that out, and takes it back however a tab ends. */
export interface VolumeLock {
  /** Whether anybody has it, in this tab's eyes. After a clear of the site's data, Chromium has other locks for new pages. */
  isTaken(): Promise<boolean>
  /** Resolves when nobody has it. The signal ends the wait. */
  whenFree(signal: AbortSignal): Promise<void>
}
export interface Channel {
  post(message: Message): void
  close(): void
}
export interface Surroundings {
  readonly lock: VolumeLock
  /** Undefined where nobody looks at anything. */
  readonly view: PageView | undefined
  openChannel(hear: (data: unknown) => void): Channel
  runtimeAvailability(): RuntimeAvailability
  hearOfVolume(listener: (news: VolumeNews) => void): () => void
  readonly id: string
  readonly revision: number
  /** So long a leader may take to say that it is there. */
  readonly answerMs: number
  /** Somebody who has the volume for so long without a word is stopped by its browser. */
  readonly silenceMs: number
}
const ANSWER_MS = 250
const SILENCE_MS = 5000

export function surroundingsOf(volume: string): Surroundings {
  if (!navigator.locks)
    throw new StorageUnavailableError("Web Locks API is required for workspace presence")
  return {
    lock: {
      isTaken: () => isVolumeTaken(volume),
      whenFree: (signal) => whenVolumeFree(volume, signal),
    },
    view: pageView(),
    openChannel(hear) {
      const channel = new BroadcastChannelConstructor(channelName(volume))
      channel.onmessage = ({ data }) => hear(data)
      return {
        post: (message) => channel.postMessage(message),
        close: () => channel.close(),
      }
    },
    runtimeAvailability,
    hearOfVolume,
    id: crypto.randomUUID(),
    revision: REVISION,
    answerMs: ANSWER_MS,
    silenceMs: SILENCE_MS,
  }
}
