/** What a page hears of the files that it watches. */
export const WatchBatchKind = { events: "events", overflow: "overflow", closed: "closed" } as const
export const WatchEventType = { change: "change", rename: "rename" } as const
export interface WatchEvent {
  readonly type: (typeof WatchEventType)[keyof typeof WatchEventType]
  /** From what is watched, or null for that itself. */
  readonly name: string | null
}
export type WatchBatch =
  | { readonly kind: typeof WatchBatchKind.events; readonly events: readonly WatchEvent[] }
  /** More happened than there was room for. Whoever keeps a picture of the files looks at all of them again. */
  | { readonly kind: typeof WatchBatchKind.overflow; readonly events: readonly [] }
  | { readonly kind: typeof WatchBatchKind.closed; readonly events: readonly [] }
