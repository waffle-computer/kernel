/** How an owner record of an image keeps its end: the page retired it, or its thread announced. */
export interface ImageLife {
  readonly retired: boolean
  /** The thread announced its exit (`thread_exit`); only a secondary can. */
  readonly exited: boolean
}

/** The image can still make requests and take signals: it neither retired nor announced its exit. */
export function liveImage(image: ImageLife): boolean {
  return !image.retired && !image.exited
}
