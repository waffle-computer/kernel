/** Between `second-thread.ts` and its Worker. */
/** Words that the Worker and we share. */
export enum Shared {
  /** Not 0: the Worker ends. */
  IS_OVER,
  /** At how many places it has written. */
  PLACES,
  WORDS,
}
/** What the Worker gets. */
export interface Orders { readonly memory: WebAssembly.Memory; readonly shared: Int32Array<SharedArrayBuffer>; readonly seed: number }
