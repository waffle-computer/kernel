/**
 * The page lifecycle for persistent filesystems: the one place that listens for
 * `visibilitychange`, `pagehide` and `pageshow` on their behalf. Loaded only by a filesystem
 * whose root is a persistent OPFS volume.
 */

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
} as const)
export type PageSignal = (typeof PageSignal)[keyof typeof PageSignal]

/** Where lifecycle changes come from: the page's document and window, or a test's fake. */
export interface PageLifecycleSource {
  /** Call `listener` with each change, for the page's life. */
  listen(listener: (signal: PageSignal) => void): void
  /** Whether the page is hidden now. */
  hidden(): boolean
}

/** What the controller asks of one filesystem. */
export interface StorageParkParticipant {
  /** `auto` when absent. */
  readonly policy: StorageParkPolicy | undefined
  /** The filesystem is still opening. */
  starting(): boolean
  /** Abandon the opening with `reason`. */
  abandonStart(reason: Error): void
  /** Let go of storage while processes stay in memory. */
  park(): Promise<unknown>
  /** Take storage back, or cancel a park still within its budget. */
  reattach(): Promise<unknown>
  /** Commit everything acknowledged so far. */
  checkpoint(): Promise<unknown>
}

const HIDDEN_START = "The page was hidden while its persistent filesystem was opening"

/**
 * Runs each lifecycle change through every registered filesystem, in the order the changes
 * arrive. A filesystem whose policy parks lets its storage go on `hidden`; any other syncs. Every
 * policy tries to park on entry to the back/forward cache. `visible` and `pageshow` take storage
 * back. The kernel runs one park or reattach at a time and a reattach that arrives while a park
 * is still within its budget cancels it, so requests sent in arrival order are enough.
 */
export class PageLifecycle {
  private readonly participants = new Map<StorageParkParticipant, ParticipantState>()

  constructor(private readonly source: PageLifecycleSource) {
    source.listen((signal) => this.apply(signal))
  }

  /**
   * Register `participant` until the returned function runs. A page already hidden, perhaps since
   * before this module loaded, counts as hiding now.
   */
  watch(participant: StorageParkParticipant): () => void {
    const state = { parksWhenHidden: parksWhenHidden(participant.policy), away: false }
    this.participants.set(participant, state)
    if (this.source.hidden()) this.leave(participant, state, false)
    return () => this.participants.delete(participant)
  }

  private apply(signal: PageSignal): void {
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
      if (state.parksWhenHidden) participant.abandonStart(new Error(HIDDEN_START))
      return
    }
    if (state.away) return
    if (!stashed && !state.parksWhenHidden) {
      settle(participant.checkpoint())
      return
    }
    state.away = true
    settle(participant.park())
  }

  private return(participant: StorageParkParticipant, state: ParticipantState): void {
    if (!state.away) return
    state.away = false
    settle(participant.reattach())
  }
}

interface ParticipantState {
  readonly parksWhenHidden: boolean
  /** A park was asked for and no reattach since. */
  away: boolean
}

/** A park, reattach or checkpoint reports its own failure: a lost owner fails the filesystem. */
function settle(pending: Promise<unknown>): void {
  pending.catch(() => {})
}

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
    },
  }
}

/** A `pagehide` into, or a `pageshow` out of, the back/forward cache. */
function fromBackForwardCache(event: Event): boolean {
  return event instanceof PageTransitionEvent && event.persisted
}

let pageLifecycle: PageLifecycle | undefined

/** The page's lifecycle controller, created with its listeners on first use. */
export function watchPageLifecycle(participant: StorageParkParticipant): () => void {
  pageLifecycle ??= new PageLifecycle(pageSource())
  return pageLifecycle.watch(participant)
}
