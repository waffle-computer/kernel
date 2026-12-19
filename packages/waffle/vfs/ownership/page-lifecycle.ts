/**
 * The page lifecycle for persistent filesystems and workspace presence: the one place that listens
 * for `visibilitychange`, `pagehide`, `pageshow` and `focus` on their behalf. Loaded only by a
 * filesystem whose root is a persistent OPFS volume, or by presence.
 */
import { OwnerLossReason, type OwnerLoss } from "../runtime-error.js"

/** How a persistent workspace treats a hidden page; `workspaceOwnership.park`. */
export const StorageParkPolicy = Object.freeze({
  /** Park on `hidden` on engines that freeze hidden pages: iOS and touch-only Android. */
  Auto: "auto",
  /** Park on every `hidden`. */
  Hidden: "hidden",
  /** Sync on `hidden` instead of parking. */
  Never: "never",
} as const)
export type StorageParkPolicy = (typeof StorageParkPolicy)[keyof typeof StorageParkPolicy]

/** A page lifecycle change, as a source reports it. */
export const PageSignal = Object.freeze({
  /** `visibilitychange` to `hidden`. */
  Hidden: "hidden",
  /** `visibilitychange` to `visible`. */
  Visible: "visible",
  /** `pagehide` into the back/forward cache. */
  Stashed: "stashed",
  /** `pageshow` from the back/forward cache. */
  Restored: "restored",
  /** The window's `focus`: the user is back from another window, the browser's own UI included. */
  Focused: "focused",
} as const)
export type PageSignal = (typeof PageSignal)[keyof typeof PageSignal]

/** Where lifecycle changes come from: the page's document and window, or a test's fake. */
export interface PageLifecycleSource {
  /** Call `listener` with each change, for the page's life. */
  listen(listener: (signal: PageSignal) => void): void
  /** Whether the page is hidden now. */
  hidden(): boolean
}

/** What happened to the page's persistent storage, as an observer hears it. */
export const StorageChange = Object.freeze({
  /** A filesystem let go of its storage; its runtime stays in memory. */
  Parked: "parked",
  /** A filesystem took its storage back, or kept it because its park was cancelled. */
  Resumed: "resumed",
  /** A filesystem lost its storage or shut down: it holds none from now on. */
  Ended: "ended",
  /** A filesystem still opening gives up its start because the page hid; told before it does. */
  Abandoned: "abandoned",
} as const)
export type StorageChange = (typeof StorageChange)[keyof typeof StorageChange]

/** A page-wide listener: workspace presence, which follows the storage its runtime holds. */
export interface PageObserver {
  /** The page became visible or hidden. */
  visibility(visible: boolean): void
  /** A registered filesystem's storage changed; `loss` says why it ended, if it was lost. */
  storage(change: StorageChange, loss: OwnerLoss | undefined): void
}

/** What the controller asks of one filesystem. */
export interface StorageParkParticipant {
  /** `auto` when absent. */
  readonly policy: StorageParkPolicy | undefined
  /** The filesystem is still opening. */
  starting(): boolean
  /** Abandon the opening with `reason`. */
  abandonStart(reason: Error): void
  /**
   * Let go of storage while processes stay in memory, for as long as it takes unless `reattach()`
   * cancels it. Answers whether storage is parked now.
   */
  park(): Promise<boolean>
  /** Take storage back, or cancel a park that still holds it. */
  reattach(): Promise<unknown>
  /** Commit everything acknowledged so far. */
  checkpoint(): Promise<unknown>
  /**
   * Read that its storage is still its own, changing nothing, and reject unless it could. Storage
   * that is gone ends the filesystem, as any use that finds it gone does.
   */
  check(): Promise<void>
  /**
   * Settles once every Worker that could hold the filesystem's OPFS handles is proven stopped, and
   * never if that cannot be proven.
   */
  readonly stopped: Promise<void>
}

const HIDDEN_START = "The page was hidden while its persistent filesystem was opening"

/**
 * Runs each lifecycle change through every registered filesystem, in the order the changes
 * arrive. A filesystem whose policy parks lets its storage go on `hidden`; any other syncs. Every
 * policy tries to park on entry to the back/forward cache. `visible` and `pageshow` take storage
 * back. The kernel runs one park or reattach at a time. It keeps trying a park that finds storage
 * busy, since it knows when that ends and its timers, unlike the page's, keep their rate while the
 * page is hidden. A reattach cancels a park that still holds storage, so requests sent in arrival
 * order are enough.
 *
 * Observers hear visibility, and every park, reattach and end of a registered filesystem's storage
 * once that filesystem has finished it, so presence lets its liveness lock go only after storage.
 *
 * Storage that is lost outdates the document for good. Chromium gives every Worker started after a
 * clear of the site's data another lock manager than the page's own, so a runtime started here
 * again could not prove its own Workers alive, nor would this page's locks mean anything to pages
 * opened since. Only a reload brings the two back together.
 */
export class PageLifecycle {
  private readonly participants = new Map<StorageParkParticipant, ParticipantState>()
  private readonly observers = new Set<PageObserver>()
  /** Filesystems that left and whose Workers are not proven stopped yet. */
  private readonly stopping = new Set<Promise<void>>()
  private lost = false

  constructor(private readonly source: PageLifecycleSource) {
    source.listen((signal) => this.apply(signal))
  }

  /** Whether the page is visible now. */
  get visible(): boolean {
    return !this.source.hidden()
  }

  /** The site's storage was lost under this document: it takes no workspace again. */
  get outdated(): boolean {
    return this.lost
  }

  /** A page that shares this one's locks lost its storage, or this page's locks proved outdated. */
  outdate(): void {
    this.lost = true
  }

  /**
   * Have every registered filesystem that is open read whether its storage is still its own, and
   * answer whether some are open and every one read its own. Observers hear of one that lost it.
   */
  async checkStorage(): Promise<boolean> {
    const open = Array.from(this.participants.keys()).filter((each) => !each.starting())
    const intact = await Promise.all(
      open.map((each) =>
        each.check().then(
          () => true,
          () => false,
        ),
      ),
    )
    return intact.length > 0 && intact.every(Boolean)
  }

  /**
   * Settles once no filesystem of this document can hold OPFS handles any more: every one that left
   * has proven its Workers stopped. Never, while one cannot. Filesystems still registered are not
   * waited for.
   */
  async stopped(): Promise<void> {
    while (this.stopping.size > 0) await Promise.all(Array.from(this.stopping))
  }

  /**
   * Register `participant`. A page already hidden, perhaps since before this module loaded,
   * counts as hiding now. The returned function unregisters it once and then tells observers its
   * storage ended, with `loss` when it was lost.
   */
  watch(participant: StorageParkParticipant): (loss?: OwnerLoss) => void {
    const state = { parksWhenHidden: parksWhenHidden(participant.policy), away: false }
    this.participants.set(participant, state)
    if (this.source.hidden()) this.leave(participant, state, false)
    return (loss) => {
      if (!this.participants.delete(participant)) return
      this.awaitStop(participant.stopped)
      if (loss?.reason === OwnerLossReason.StorageLost) this.outdate()
      // A filesystem leaves from inside its own shutdown or failure; observers hear it after.
      queueMicrotask(() => this.tell(StorageChange.Ended, loss))
    }
  }

  private awaitStop(stopped: Promise<void>): void {
    this.stopping.add(stopped)
    void stopped.then(() => this.stopping.delete(stopped), ignore)
  }

  /** Register `observer` until the returned function runs. */
  observe(observer: PageObserver): () => void {
    this.observers.add(observer)
    return () => this.observers.delete(observer)
  }

  private apply(signal: PageSignal): void {
    // The browser's dialogs and developer tools clear a site's data without hiding its page.
    if (signal === PageSignal.Focused) {
      void this.checkStorage()
      return
    }
    this.storageSignal(signal)
    if (signal !== PageSignal.Hidden && signal !== PageSignal.Visible) return
    const visible = signal === PageSignal.Visible
    for (const observer of Array.from(this.observers)) observer.visibility(visible)
  }

  private storageSignal(signal: PageSignal): void {
    for (const [participant, state] of this.participants) {
      if (signal === PageSignal.Visible || signal === PageSignal.Restored) {
        this.return(participant, state)
        continue
      }
      this.leave(participant, state, signal === PageSignal.Stashed)
    }
  }

  private leave(participant: StorageParkParticipant, state: ParticipantState, stashed: boolean) {
    if (participant.starting()) {
      if (!state.parksWhenHidden) return
      this.tell(StorageChange.Abandoned, undefined)
      participant.abandonStart(new Error(HIDDEN_START))
      return
    }
    if (state.away) return
    if (!stashed && !state.parksWhenHidden) {
      settle(participant.checkpoint())
      return
    }
    state.away = true
    participant.park().then((parked) => {
      if (parked && this.participants.has(participant)) this.tell(StorageChange.Parked, undefined)
    }, ignore)
  }

  private return(participant: StorageParkParticipant, state: ParticipantState): void {
    if (!state.away) return
    state.away = false
    participant.reattach().then(() => {
      if (this.participants.has(participant)) this.tell(StorageChange.Resumed, undefined)
    }, ignore)
  }

  private tell(change: StorageChange, loss: OwnerLoss | undefined): void {
    for (const observer of Array.from(this.observers)) observer.storage(change, loss)
  }
}

interface ParticipantState {
  readonly parksWhenHidden: boolean
  /** A park was asked for and no reattach since. */
  away: boolean
}

/** A park, reattach or checkpoint reports its own failure: a lost owner fails the filesystem. */
function settle(pending: Promise<unknown>): void {
  pending.catch(ignore)
}

function ignore(): void {}

let autoParks: boolean | undefined

/** `auto` parks where the engine freezes hidden pages; resolved once per page. */
function parksWhenHidden(policy: StorageParkPolicy | undefined): boolean {
  if (policy === StorageParkPolicy.Hidden) return true
  if (policy === StorageParkPolicy.Never) return false
  autoParks ??= freezesHiddenPages()
  return autoParks
}

/** iOS-family WebKit, or a touch-only device. Without a DOM, never. */
function freezesHiddenPages(): boolean {
  if (typeof CSS !== "undefined" && CSS.supports("-webkit-touch-callout", "none")) return true
  if (typeof matchMedia !== "function") return false
  return matchMedia("(any-hover: none)").matches
}

/** The page's own document and window, or nothing to listen to outside a page. */
function pageSource(): PageLifecycleSource {
  return {
    hidden: () => globalThis.document?.visibilityState === "hidden",
    listen(listener) {
      const page = globalThis.document
      if (!page || typeof addEventListener !== "function") return
      page.addEventListener("visibilitychange", () =>
        listener(page.visibilityState === "hidden" ? PageSignal.Hidden : PageSignal.Visible),
      )
      addEventListener("pagehide", (event) => {
        if (fromBackForwardCache(event)) listener(PageSignal.Stashed)
      })
      addEventListener("pageshow", (event) => {
        if (fromBackForwardCache(event)) listener(PageSignal.Restored)
      })
      addEventListener("focus", () => listener(PageSignal.Focused))
    },
  }
}

/** A `pagehide` into, or a `pageshow` out of, the back/forward cache. */
function fromBackForwardCache(event: Event): boolean {
  return event instanceof PageTransitionEvent && event.persisted
}

let controller: PageLifecycle | undefined

/** The page's lifecycle controller, created with its listeners on first use. */
export function pageLifecycle(): PageLifecycle {
  controller ??= new PageLifecycle(pageSource())
  return controller
}
