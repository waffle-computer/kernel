import { difference } from "./picture.ts"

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

interface Version<State> {
  readonly picture: string
  readonly state: State
}

/**
 * Every state of the tree, one for each finished call, and how far an answered `fsync` reached. After
 * a crash the volume has to show one whole state, and none from before that point.
 */
export class History<State> {
  private readonly versions: Version<State>[]
  private confirmedAt = 0

  constructor(picture: string, state: State) {
    this.versions = [{ picture, state }]
  }

  get latest(): number {
    return this.versions.length - 1
  }

  get confirmed(): number {
    return this.confirmedAt
  }

  add(picture: string, state: State): void {
    this.versions.push({ picture, state })
  }

  /** An `fsync` asked at `version` answered that all is saved. */
  confirm(version: number): void {
    this.confirmedAt = Math.max(this.confirmedAt, version)
  }

  stateAt(version: number): State {
    return this.versions[version]!.state
  }

  /** `misses` says what else is wrong if this is the state that a mount shows. */
  judge(
    picture: string,
    misses: (state: State) => string | undefined = () => undefined,
  ): Judgement {
    // The newest, since later states may look the same again.
    const version = this.versions.findLastIndex((known) => known.picture === picture)
    for (let same = version; same >= this.confirmedAt; same--) {
      const known = this.versions[same]!
      if (known.picture === picture && misses(known.state) === undefined)
        return { outcome: Outcome.ALLOWED, version: same, detail: "" }
    }
    if (version >= this.confirmedAt)
      return { outcome: Outcome.DIFFERENT, version, detail: misses(this.versions[version]!.state)! }
    const expected = this.versions[this.confirmedAt]!.picture
    const outcome = version < 0 ? Outcome.UNKNOWN : Outcome.LOST
    const reached = version < 0 ? "no state it ever had" : `state ${version}`
    const detail = `fsync covered state ${this.confirmedAt} of ${this.latest}, the mount shows ${reached}\n${difference(expected, picture)}`
    return { outcome, version, detail }
  }

  /** The oldest state that a mount may show and that looks the same. */
  oldestLike(version: number): State {
    const { picture } = this.versions[version]!
    return this.versions.find(
      (known, index) => index >= this.confirmedAt && known.picture === picture,
    )!.state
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
    return other
  }

  /** How many of the oldest states both have. */
  sharedWith(other: History<State>): number {
    const parted = this.versions.findIndex((version, index) => other.versions[index] !== version)
    return parted < 0 ? this.versions.length : parted
  }

  /** The volume goes on from `version`. What came after it never happened. */
  goBackTo(version: number): void {
    this.versions.length = version + 1
  }
}
