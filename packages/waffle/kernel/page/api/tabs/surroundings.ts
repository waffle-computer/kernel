/** What a tab needs of its page and of the browser to share a workspace. A test plays both. */
import type { RuntimeAvailability } from "../../../../core/control/page-owner.ts"
import { BroadcastChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import { hasVolumeOwner, isVolumeWith, VolumeLine } from "../../../../store/disk/disk-watch.ts"
import { holdLock, type Locks, whenReleased } from "../../../../store/disk/web-locks.ts"
import { StorageUnavailableError } from "../../../../vfs/runtime-error.ts"
import { runtimeAvailability } from "../life/page-owner.ts"
import { type PageView, pageView } from "../life/parking.ts"
import { hearOfVolume, type VolumeNews } from "../life/volume-news.ts"
import { channelName, type Message, REVISION, viewName } from "./messages.ts"

/** Whoever leads a workspace has the lock of its volume. The browser gives that out, and takes it back however a tab ends. */
export interface VolumeLock {
  /** Whether anybody has it, in this tab's eyes. After a clear of the site's data, Chromium has other locks for new pages. */
  isTaken(): Promise<boolean>
  /** Whether the runtime with this `life` has it, in the same eyes. */
  isWith(life: string): Promise<boolean>
  /** Resolves when the runtime with this `life` hasn't it. The signal ends the wait. */
  whenLeft(life: string, signal: AbortSignal): Promise<void>
}
export interface Channel<Said> {
  post(message: Said): void
  close(): void
}
/** What two tabs need when one of them shows terminals of the other. Each view has a name. */
export interface ViewLinks {
  open<Said>(viewer: string, hear: (data: unknown) => void): Channel<Said>
  /** Resolves when this tab has the view's lock. It keeps that until the signal, or until it ends, however that happens. */
  hold(viewer: string, signal: AbortSignal): Promise<void>
  /** Resolves when the tab with the view is gone. The signal ends the wait. */
  whenGone(viewer: string, signal: AbortSignal): Promise<void>
}
export interface Surroundings {
  readonly lock: VolumeLock
  readonly links: ViewLinks
  /** Undefined where nobody looks at anything. */
  readonly view: PageView | undefined
  openChannel(hear: (data: unknown) => void): Channel<Message>
  runtimeAvailability(): RuntimeAvailability
  hearOfVolume(listener: (news: VolumeNews) => void): () => void
  newId(): string
  readonly id: string
  readonly revision: number
  /** So long a leader may take to say that it is there. */
  readonly answerMs: number
  /** Somebody who has the volume for so long without a word is stopped by its browser. */
  readonly silenceMs: number
}
const ANSWER_MS = 250
const SILENCE_MS = 5000

function open<Said>(name: string, hear: (data: unknown) => void): Channel<Said> {
  const channel = new BroadcastChannelConstructor(name)
  channel.onmessage = ({ data }) => hear(data)
  return {
    post: (message) => channel.postMessage(message),
    close: () => channel.close(),
  }
}
/** With `locks` a test puts its own in their place. */
export async function holdUntil(locks: Locks, name: string, signal: AbortSignal): Promise<void> {
  const giveBack = await holdLock(locks, name, signal)
  if (signal.aborted) return giveBack()
  signal.addEventListener("abort", () => void giveBack())
}
function linksOf(volume: string): ViewLinks {
  const { locks } = navigator
  return {
    open: (viewer, hear) => open(viewName(volume, viewer), hear),
    hold: (viewer, signal) => holdUntil(locks, viewName(volume, viewer), signal),
    whenGone: (viewer, signal) => whenReleased(locks, viewName(volume, viewer), signal),
  }
}
/** With `locks` a test puts its own in their place. */
export function volumeLockOf(
  volume: string,
  locks: Pick<LockManager, "query" | "request">,
): VolumeLock {
  const line = new VolumeLine(volume, locks)
  return {
    isTaken: () => hasVolumeOwner(volume, locks),
    isWith: (life) => isVolumeWith(volume, life, locks),
    whenLeft: (life, signal) => line.whenLeft(life, signal),
  }
}
const newId = (): string => crypto.randomUUID()

export function surroundingsOf(volume: string): Surroundings {
  if (!navigator.locks)
    throw new StorageUnavailableError("Web Locks API is required for workspace presence")
  return {
    lock: volumeLockOf(volume, navigator.locks),
    view: pageView(),
    links: linksOf(volume),
    openChannel: (hear) => open(channelName(volume), hear),
    runtimeAvailability,
    hearOfVolume,
    newId,
    id: newId(),
    revision: REVISION,
    answerMs: ANSWER_MS,
    silenceMs: SILENCE_MS,
  }
}
