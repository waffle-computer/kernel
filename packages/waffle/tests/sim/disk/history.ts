import { difference } from "./picture.ts"
import type { Span } from "./states.ts"

/** What a mount showed, held against everything the volume may show. */
export const Outcome = {
  ALLOWED: "allowed",
  LOST: "lost",
  UNKNOWN: "unknown",
  /** The names and contents are right, but something else is not. */
  DIFFERENT: "different",
} as const
export type Outcome = (typeof Outcome)[keyof typeof Outcome]

export interface Judgement {
  readonly outcome: Outcome
  readonly version: number
  readonly detail: string
}

export interface Version<State> {
  readonly picture: string
  readonly state: State
}

/** Where on the disk a state was when an `fsync` said that it is saved. */
export interface Place {
  /** So many flushes had returned. */
  readonly flush: number
  /** The number of the last commit. */
  readonly group: number
}
interface Covered extends Place {
  readonly version: number
  /** The newest state by then. That commit has nothing that came later. */
  readonly latest: number
}

/**
 * Every state of the tree, one for each finished call, and how far an answered `fsync` reached. After
 * a crash the volume has to show one whole state, and none from before that point.
 */
export class History<State> {
  private readonly versions: Version<State>[]
  private confirmedAt = 0
  /** What answered `fsync`s covered, oldest first. */
  private covered: readonly Covered[] = []
  /** Since when a mount has said that saved changes are missing, and was right. It says so until somebody has seen it. */
  lostSince: number | undefined
  /** The same of the last loss that somebody has seen. */
  seenSince: number | undefined
  /** The disk itself says so, for a mount that goes by the commit with this number. Then every mount has to say it that has this one. */
  gapAt: number | undefined
  /** The version from which the last mount has gone on. */
  private mountedAt: number | undefined
  /** The versions from which mounts have gone on, and when each was made. */
  private adopted: ReadonlyMap<number, readonly Span[]> = new Map()

  constructor(picture: string, state: State) {
    this.versions = [{ picture, state }]
  }

  get latest(): number {
    return this.versions.length - 1
  }

  /** Nothing has happened since the last mount. */
  get isMounted(): boolean {
    return this.mountedAt === this.latest
  }

  get confirmed(): number {
    return this.confirmedAt
  }

  add(picture: string, state: State): void {
    this.versions.push({ picture, state })
  }

  /** An `fsync` asked at `version` answered that all is saved. */
  confirm(version: number, place: Place): void {
    this.confirmedAt = Math.max(this.confirmedAt, version)
    this.covered = this.covered.concat({ version, latest: this.latest, ...place })
  }
  /** The same `fsync`s answered here, as far as both have the same states. */
  confirmLike(other: History<State>): void {
    const shared = this.sharedWith(other)
    const news = other.covered.filter(
      (place) => place.version < shared && !this.covered.includes(place),
    )
    this.covered = this.covered.concat(news)
    this.confirmedAt = Math.max(this.confirmedAt, Math.min(other.confirmedAt, shared - 1))
  }
  /** The last state that was saved with the first so many flushes, or before any. */
  savedBy(flushes: number): number {
    return this.lastWith(({ flush }) => flush <= flushes)
  }
  /** The last one that was saved with a commit before this one. */
  savedBefore(commit: number): number {
    return this.lastWith(({ group }) => group < commit)
  }
  /** Each state that may be the last one without this commit, when `version` has all of that. */
  statesBefore(commit: number, version: number): readonly number[] {
    const least = this.savedBefore(commit)
    const known = this.covered.filter(({ group }) => group === commit - 1)
    const most = Math.min(version - 1, ...known.map(({ latest }) => latest))
    return Array.from({ length: Math.max(1, most - least + 1) }, (_, index) => least + index)
  }
  private lastWith(isMeant: (place: Place) => boolean): number {
    return Math.max(0, ...this.covered.filter(isMeant).map(({ version }) => version))
  }

  stateAt(version: number): State {
    return this.versions[version]!.state
  }
  /** All of them until this one, oldest first. */
  upTo(version: number): readonly Version<State>[] {
    return this.versions.slice(0, version + 1)
  }

  /**
   * `misses` says what else is wrong if this is the state that a mount shows. `looksOf`: what a state looks like when the mount
   * lacks something, or nothing when that must not be missing.
   */
  judge(
    picture: string,
    misses: (state: State) => string | undefined = () => undefined,
    looksOf = (known: Version<State>): string | undefined => known.picture,
  ): Judgement {
    // The newest, since later states may look the same again.
    const version = this.versions.findLastIndex((known) => looksOf(known) === picture)
    for (let same = version; same >= this.confirmedAt; same--) {
      const known = this.versions[same]!
      if (looksOf(known) === picture && misses(known.state) === undefined)
        return { outcome: Outcome.ALLOWED, version: same, detail: "" }
    }
    if (version >= this.confirmedAt)
      return { outcome: Outcome.DIFFERENT, version, detail: misses(this.versions[version]!.state)! }
    const saved = this.versions[this.confirmedAt]!
    const expected = looksOf(saved) ?? saved.picture
    const outcome = version < 0 ? Outcome.UNKNOWN : Outcome.LOST
    const reached = version < 0 ? "no state it ever had" : `state ${version}`
    const detail = `fsync covered state ${this.confirmedAt} of ${this.latest}, the mount shows ${reached}\n${difference(expected, picture)}`
    return { outcome, version, detail }
  }

  /** Every state that a mount may show and that fits, as `judge` takes them, oldest first. */
  fitting(
    picture: string,
    misses: (state: State) => string | undefined,
    looksOf: (known: Version<State>) => string | undefined,
  ): readonly number[] {
    const isIt = (known: Version<State>): boolean =>
      looksOf(known) === picture && misses(known.state) === undefined
    return this.versions.flatMap((known, version) =>
      version >= this.confirmedAt && isIt(known) ? [version] : [],
    )
  }

  pictureAt(version: number): string {
    return this.versions[version]!.picture
  }

  /** Whether the volume may look like this, as far as this history goes. */
  knows(picture: string): boolean {
    return this.judge(picture).outcome === Outcome.ALLOWED
  }

  /** The same states so far, to go another way from here. */
  fork(): History<State> {
    const { picture, state } = this.versions[0]!
    const other = new History(picture, state)
    other.versions.splice(0, 1, ...this.versions)
    other.confirmedAt = this.confirmedAt
    other.covered = this.covered
    other.lostSince = this.lostSince
    other.seenSince = this.seenSince
    other.gapAt = this.gapAt
    other.adopted = this.adopted
    other.mountedAt = this.mountedAt
    return other
  }

  /** When this version may have been made, if a mount had to find that out. */
  timesOf(version: number): readonly Span[] | undefined {
    return this.adopted.get(version)
  }

  /** How many of the oldest states both have. */
  sharedWith(other: History<State>): number {
    const parted = this.versions.findIndex((version, index) => other.versions[index] !== version)
    return parted < 0 ? this.versions.length : parted
  }

  /** A mount shows `version`, and the volume goes on from there. What came after it never happened. `changed`: when it may have been made. */
  goBackTo(version: number, changed: readonly Span[]): void {
    const older = Array.from(this.adopted).filter(([one]) => one < version)
    this.adopted = new Map(older.concat([[version, changed]]))
    this.versions.length = version + 1
    this.mountedAt = version
    this.covered = this.covered
      .filter((place) => place.version <= version)
      .map((place) => ({ ...place, latest: Math.min(place.latest, version) }))
  }
}
