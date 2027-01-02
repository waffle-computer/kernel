/** Private messages between the page and Workers with the kernel tables. A request
 * number distinguishes a late answer from a request for a reused part. */
export type FromPage =
  | { readonly home: number; readonly buffer: SharedArrayBuffer }
  | { readonly forgetPart: number }
  | { readonly answeredPart: number; readonly request: number; readonly errno: number }

export type ToPage =
  | { readonly wantPart: number; readonly request: number }
  | { readonly leavingPart: number }

export interface Recipient {
  readonly number: number
  readonly worker: { postMessage(message: FromPage): void }
}

/** Also check the row when the Worker that changed it could not send a message. */
export const RECHECK_MS = 10

export const pause = (ms = RECHECK_MS): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))
