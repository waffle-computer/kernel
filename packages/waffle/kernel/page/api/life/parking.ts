/**
 * A page that nobody looks at gives its volume to others: a phone stops it at any moment, and then nobody could open the files.
 * Its programs live on, and wait when they need the disk. It takes the volume back when somebody looks at it again.
 *
 * A hidden page that keeps its volume is not told to save. The disk Worker does that by itself, at most a few seconds after a
 * change, and a browser that only hides a page lets its Workers go on.
 */
import {
  doubtFile,
  fileState,
  isComingBack,
  isDiskGone,
  isVolumeFree,
  letGo,
  takeBack,
  tellHidden,
  tellSeen,
  tellStopped,
} from "../../../../store/disk/disk-hold.ts"
import { holdStopped } from "../../../../store/disk/stopped-lock.ts"
import type { Locks } from "../../../../store/disk/web-locks.ts"
import { FileState, Head } from "../../../tables/store.ts"
import { changeOrLook } from "../../../events/page-waits.ts"
import { leaveVolume, waitForStop } from "../../leave.ts"
import type { Machine } from "../page.ts"
import { Park } from "./options.ts"
import { Fate, tellOfVolume } from "./volume-news.ts"

export const Sight = Object.freeze({
  Hidden: "hidden",
  Visible: "visible",
  /** The page is left. The browser may keep it for a person who goes back. */
  Left: "left",
  /**
   * The browser is about to stop the page and its Workers wherever they are, because it keeps a page that was left, or for a tab in the
   * background. Only Chromium says so.
   */
  Stopped: "stopped",
  /** They go on. Nobody has to look at the page for that. */
  Resumed: "resumed",
  /** Somebody went back to a page that the browser had kept. */
  Restored: "restored",
  /** Its window is used again. The browser's own menus can have cleared the site's data meanwhile, and that hides no page. */
  Focused: "focused",
} as const)
export type Sight = (typeof Sight)[keyof typeof Sight]

/** What a page knows about who looks at it. A test plays one. */
export interface PageView {
  isHidden(): boolean
  /** The browser stops pages that nobody looks at. */
  isStoppedWhenHidden(): boolean
  /** So long a page that is left may wait for its last save. Without it, as long as a person who goes on hardly notices. */
  readonly lastSaveMs?: number
  /** And so long one that is about to be stopped may wait until its volume's lock is free. */
  readonly lockMs?: number
  /** With these it says that it was stopped with its volume. */
  readonly locks?: Locks
  /** Answers how to end it. */
  listen(listener: (sight: Sight) => void): () => void
}
/** What a machine with a volume tells of it. */
type OpenVolume = Pick<Machine, "lostChanges"> & { readonly files: Pick<Machine["files"], "w"> }
const HIDDEN_START = "The page was hidden while its persistent filesystem was opening"
/** WebKit loses some wake-ups. */
const LOOK_MS = 50

export class Parking {
  private readonly start = new AbortController()
  private readonly stopListening: () => void
  private readonly parksWhenHidden: boolean
  private w: Int32Array | undefined
  private lostChanges: Machine["lostChanges"]
  private isAway = false
  private isEnding = false
  private isOver = false
  /** Ends what the page says while it is stopped with its volume. */
  private goesOn: (() => void) | undefined

  constructor(
    private readonly view: PageView,
    park: Park,
    private readonly volume: string,
  ) {
    this.parksWhenHidden =
      park === Park.Hidden || (park === Park.Auto && this.view.isStoppedWhenHidden())
    this.stopListening = view.listen((sight) => this.see(sight))
    if (view.isHidden()) this.hide()
  }
  /** Aborted when the page is left, or hidden, before it has the volume. It would have to give it away at once. */
  get gaveUp(): AbortSignal {
    return this.start.signal
  }
  /** The page has the volume. */
  opened({ files: { w }, lostChanges }: OpenVolume): void {
    this.w = w
    this.lostChanges = lostChanges
    tellHidden(w, this.view.isHidden())
    if (!this.view.isHidden()) tellSeen(w)
  }
  /**
   * The runtime ends. That can take as long as the disk refuses its last save, so a page that is hidden or left meanwhile still gives the
   * volume to others. It never takes it back any more, which would keep the end from its own.
   */
  end(isLost: boolean): void {
    if (this.isEnding) return
    this.isEnding = true
    // Whoever shares the volume hears of the loss, perhaps only after this. For them it is no app that has finished.
    if (!isLost) tellOfVolume({ fate: Fate.Ended })
  }
  stop(): void {
    this.isOver = true
    this.stopListening()
    this.goesOn?.()
    // For `tellBack`, which would look once more.
    if (this.w) Atomics.notify(this.w, Head.FILE_STATE)
  }

  private see(sight: Sight): void {
    if (this.w) tellHidden(this.w, this.view.isHidden())
    if (sight === Sight.Left) return this.leave()
    if (sight === Sight.Hidden) return this.hide()
    if (sight === Sight.Stopped) return this.halt()
    if (sight === Sight.Resumed) return this.goOn()
    if (this.isEnding) return
    if (sight === Sight.Focused) return this.doubt()
    this.comeBack()
  }
  private hide(): void {
    if (!this.parksWhenHidden) return
    if (!this.w) return this.giveUp()
    this.isAway = true
    // A phone may stop this page now, and never let it go on.
    this.lostChanges?.look()
    letGo(this.w)
    // Before the app hears of it. That can take its time over it, and the browser can end the page meanwhile.
    void this.noteUntilClosed(this.w)
    if (!this.isEnding) tellOfVolume({ fate: Fate.Away })
  }
  /** Notes what isn't saved yet, and once the file is closed, what the last save has left out. */
  private async noteUntilClosed(w: Int32Array): Promise<void> {
    const { lostChanges } = this
    if (!lostChanges) return
    lostChanges.leaveNote()
    const isWaiting = (): boolean =>
      this.isAway && !this.isOver && !isVolumeFree(w) && !isDiskGone(w)
    while (isWaiting()) await changeOrLook(w, Head.FILE_STATE, fileState(w), LOOK_MS)
    if (this.isAway && !this.isOver) lostChanges.leaveNote()
  }
  private giveUp(): void {
    // Its end ends the start too, and has told of itself.
    if (this.isEnding) return
    tellOfVolume({ fate: Fate.GivenUp })
    this.start.abort(new Error(HIDDEN_START))
  }
  private leave(): void {
    // The browser may keep the page, with a volume that nobody else can have then.
    if (!this.w) return this.giveUp()
    this.isAway = true
    const note = (): void => this.lostChanges?.leaveNote()
    leaveVolume(this.w, note, this.view.lastSaveMs)
    note()
    tellOfVolume({ fate: Fate.Away })
  }
  /** One that keeps its volume when it is hidden also keeps the lock now, and nobody waits for its file. */
  private halt(): void {
    if (!this.w) return
    tellStopped(this.w, true)
    if (!this.isAway || waitForStop(this.w, this.view.lockMs)) return
    const { locks } = this.view
    // From here on others may have the browser end this page. Its last save has had its time, and what is missing is noted.
    if (locks) this.goesOn ??= holdStopped(this.volume, locks)
  }
  /** One that has given its volume away takes it back only when somebody looks at it. */
  private goOn(): void {
    this.goesOn?.()
    this.goesOn = undefined
    if (this.w) tellStopped(this.w, false)
  }
  private comeBack(): void {
    if (!this.w) return
    tellSeen(this.w)
    if (!this.isAway) return
    this.isAway = false
    this.lostChanges?.back()
    takeBack(this.w)
    void this.tellBack(this.w)
  }
  /** If somebody else has the volume, or has written to it, the runtime hears of a loss instead. */
  private async tellBack(w: Int32Array): Promise<void> {
    const isGone = (): boolean => this.isOver || isDiskGone(w)
    while (isComingBack(w) && !isGone())
      await changeOrLook(w, Head.FILE_STATE, fileState(w), LOOK_MS)
    if (this.isAway || this.isEnding || fileState(w) !== FileState.OPEN) return
    this.lostChanges?.reopened()
    tellOfVolume({ fate: Fate.Back })
  }
  private doubt(): void {
    if (this.w) doubtFile(this.w)
  }
}

/** The browser had kept this page. */
const isRestored = (event: Event): boolean =>
  event instanceof PageTransitionEvent && event.persisted

/** This page, or nothing where there is none. */
export function pageView(): PageView | undefined {
  const { document } = globalThis
  if (!document) return undefined
  return {
    isHidden: () => document.visibilityState === "hidden",
    isStoppedWhenHidden: () =>
      CSS.supports("-webkit-touch-callout", "none") || matchMedia("(any-hover: none)").matches,
    locks: navigator.locks,
    listen(listener) {
      const over = new AbortController()
      const { signal } = over
      // A script on the page may send such events too, and they mean nothing.
      const tell =
        (sightOf: (event: Event) => Sight | undefined) =>
        (event: Event): void => {
          const sight = event.isTrusted ? sightOf(event) : undefined
          if (sight) listener(sight)
        }
      const seen = (): Sight =>
        document.visibilityState === "hidden" ? Sight.Hidden : Sight.Visible
      const shown = (event: Event) => (isRestored(event) ? Sight.Restored : undefined)
      // Called on the page itself, because packing lets a module name the event `freeze` only there.
      document.addEventListener("visibilitychange", tell(seen), { signal })
      document.addEventListener(
        "freeze",
        tell(() => Sight.Stopped),
        { signal },
      )
      document.addEventListener(
        "resume",
        tell(() => Sight.Resumed),
        { signal },
      )
      globalThis.addEventListener(
        "pagehide",
        tell(() => Sight.Left),
        { signal },
      )
      globalThis.addEventListener("pageshow", tell(shown), { signal })
      globalThis.addEventListener(
        "focus",
        tell(() => Sight.Focused),
        { signal },
      )
      return () => over.abort()
    },
  }
}
