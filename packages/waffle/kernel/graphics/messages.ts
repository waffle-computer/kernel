/** What the page and a Worker send each other about the graphics card. The memory of a connection goes with them, and the rest is in there. */
import { EBADF, ENODEV } from "../abi/wire.ts"

export const Ask = {
  /** A program opens a connection. */
  Open: "open",
  /** A thread uses one that another thread has opened. */
  Find: "find",
} as const
export const Tell = {
  Close: "close",
  /** A process may be over. The tables say so. */
  Ended: "ended",
} as const

/** One connection, as both ends have it. `reader` keeps a second thread from reading at the same time. */
export interface Link {
  readonly id: number
  readonly control: SharedArrayBuffer
  readonly commands: SharedArrayBuffer
  readonly replies: SharedArrayBuffer
  readonly arena: SharedArrayBuffer
  readonly reader: SharedArrayBuffer
}
/** A process and which of its programs, as `P.Executed` counts them. After `exec` the connections of the last one are nobody's. */
export interface Image {
  readonly pid: number
  readonly image: number
}
/** `slot` is the row of the process, and `app` the number of the program that the page has started it with. */
export interface OpenQuestion extends Image {
  readonly kind: typeof Ask.Open
  readonly slot: number
  readonly app: number
  readonly worker: number
}
export interface FindQuestion extends Image {
  readonly kind: typeof Ask.Find
  readonly id: number
  readonly worker: number
}
export type Question = OpenQuestion | FindQuestion
export interface CloseNews extends Image {
  readonly kind: typeof Tell.Close
  readonly id: number
  readonly worker: number
}
export type News = CloseNews | { readonly kind: typeof Tell.Ended; readonly pid: number }
/** Or why there is none, as a negative errno. */
export type Answer = Link | number

/** To the page. Each Worker counts its questions. */
export type GraphicsRequest =
  | { readonly graphics: Question; readonly number: number }
  | { readonly graphics: News }
/** From the page. */
export type GraphicsReply =
  | { readonly graphics: Answer; readonly number: number }
  /** Nobody uses this connection any more, so a Worker that knows it drops its memory. */
  | { readonly graphics: Gone }
export interface Gone extends Image {
  readonly id: number
}

/** The page's half. */
export interface Desk {
  answer(question: Question): Answer
  hear(news: News): void
}
/** For a page that has opened no display, so that no program can have a graphics card. */
export const NO_DESK: Desk = {
  answer: ({ kind }) => (kind === Ask.Open ? -ENODEV : -EBADF),
  hear() {},
}
