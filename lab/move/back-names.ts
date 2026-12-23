/** What the pages of `back.ts` and main's file Worker agree on. */
export const BACK_VOLUME = "back"
export const BACK_CHANNEL = "back"
/** How the page with main's kernel supplies its programs. */
export enum Placement {
  /**
   * As `bash-web` and `bun-wasm` do it: a program is registered, and a short text stands at each of its paths. The
   * page stops with a conflict when a file is there that has another text.
   */
  MARKED = "marked",
  /** As Waffle OS does it: `/usr` and `/bin` are links into the folder of an image, and an image that is complete stays as it is. */
  IN_IMAGE = "image",
}
export const PACKAGE = "lab"
/** What main's `installPrograms` writes to all paths of a program. */
export const markerOf = (path: string): string => `waffle program: ${PACKAGE} ${path}\n`
export enum BackMessage {
  SAVE = "save",
  SAVED = "saved",
  LOST = "lost",
}
