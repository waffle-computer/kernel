/** What can be wrong with the browser's storage. A disk Worker with one of these names has it from its first line on. */
export const Trouble = {
  /** The browser gives this site no storage. */
  NO_DIRECTORY: "no directory",
  NO_HANDLES: "no handles",
  NO_VOLUME_LOCK: "no lock for the volume",
  NO_LIFE_LOCK: "no lock for the Worker's life",
  /** The first look at the storage fails. */
  LOOKUP_NOT_READABLE: "the lookup cannot be read",
  LOOKUP_ABORTED: "the lookup is aborted",
  LOOKUP_NO_ROOM: "the lookup has no room",
  /** The device fails at every read. Chromium says it like this. */
  UNREADABLE: "nothing can be read",
  /** It takes what is written and never says that it is safe. */
  NO_FLUSH: "every flush fails",
} as const
export type Trouble = (typeof Trouble)[keyof typeof Trouble]

/** What a case knows of an error that the page got. */
export interface Told {
  readonly name: string
  readonly code: string | undefined
  readonly errno: number | undefined
  readonly message: string
}
/** What the Worker that looks after the files of a test can do. */
export const Deed = {
  NAMES: "names",
  /** A sum of all bytes of a volume. */
  SUM: "sum",
  /** Both root records are there in part. */
  TEAR: "tear",
  /** As a later version of the store would have written it. */
  RENEW: "renew",
  /** Has the file open until `RELEASE`, without the volume's lock. A tab that is just ending can do that. */
  HOLD: "hold",
  RELEASE: "release",
  /** Deletes the volume's file, as a person can in the browser's tools. */
  DELETE: "delete",
} as const
export type Deed = (typeof Deed)[keyof typeof Deed]
export interface Order {
  readonly deed: Deed
  readonly volume: string
}
