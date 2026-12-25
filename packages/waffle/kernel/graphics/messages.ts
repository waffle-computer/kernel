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
  /** A process has another program from here on. */
  Replaced: "replaced",
  /** A process may be over. The tables know. */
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
/** `slot` is the row of the process, and `app` the number of the program that the page has started it with. */
export interface OpenQuestion {
  readonly kind: typeof Ask.Open
  readonly pid: number
  readonly slot: number
  readonly app: number
  /** The thread that asks: its row, the number there, which no other thread gets, and its Worker. */
  readonly by: number
  readonly thread: number
  readonly worker: number
}
export interface FindQuestion {
  readonly kind: typeof Ask.Find
  readonly pid: number
  readonly id: number
  readonly worker: number
}
export type Question = OpenQuestion | FindQuestion
export interface CloseNews {
  readonly kind: typeof Tell.Close
  readonly pid: number
  readonly id: number
  readonly worker: number
}
export type News =
  | CloseNews
  | { readonly kind: typeof Tell.Replaced | typeof Tell.Ended; readonly pid: number }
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
export interface Gone {
  readonly pid: number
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
