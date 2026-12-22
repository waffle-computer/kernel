import { nameOf, type Content } from "./content.ts"

/** What a file may hold. `undefined` stands for no file. */
type Version = string | undefined

/** One file, as the answers to its changes allow it to be. */
class ExpectedFile {
  private versions = new Set<Version>([undefined])
  private readonly underWay = new Set<{ readonly version: Version }>()

  allows(version: Version): boolean {
    return this.versions.has(version)
  }

  get allowed(): readonly Version[] {
    return Array.from(this.versions)
  }

  /** The site's data was cleared, and every file with it. */
  cleared(): void {
    this.versions.add(undefined)
  }

  /** A change was asked for. From now on it may have happened. */
  change(version: Version): PendingChange {
    const change = { version }
    this.versions.add(version)
    this.underWay.add(change)
    return {
      promised: () => {
        this.underWay.delete(change)
        this.versions = new Set(Array.from(this.underWay, (other) => other.version).concat(version))
      },
      ended: () => void this.underWay.delete(change),
    }
  }
}

export interface PendingChange {
  /** The workspace promised to keep it. */
  promised(): void
  /** It failed, or its page died. Nothing makes it happen later. */
  ended(): void
}

/** Whether a workspace has to be there. */
export const Presence = {
  THERE: "there",
  /** A create or a removal ended without an answer, or the site's data was cleared. */
  UNKNOWN: "unknown",
  GONE: "gone",
} as const
export type Presence = (typeof Presence)[keyof typeof Presence]

export class ExpectedWorkspace {
  presence: Presence
  readonly files = new Map<string, ExpectedFile>()

  constructor(
    readonly id: string,
    presence: Presence,
  ) {
    this.presence = presence
  }

  /** `content` is undefined for a file that is to go. */
  write(file: string, content: Content | undefined): PendingChange {
    const version = content && nameOf(content)
    return this.files.getOrInsertComputed(file, () => new ExpectedFile()).change(version)
  }

  /** The first of `files` that no answer explains, by default of all. */
  mismatch(
    found: Readonly<Record<string, string>>,
    files: Iterable<string> = this.files.keys(),
  ): string | undefined {
    for (const file of files) {
      const expected = this.files.getOrInsertComputed(file, () => new ExpectedFile())
      if (expected.allows(found[file])) continue
      return `${file} holds ${found[file] ?? "nothing"}, expected ${expected.allowed.join(" or ")}`
    }
    return undefined
  }
}

/** What the answers so far promise about the site's workspaces. */
export class ExpectedWorkspaces {
  private readonly byId = new Map<string, ExpectedWorkspace>()
  /** Names of workspaces whose create never answered. */
  private readonly unanswered = new Set<string>()

  get all(): readonly ExpectedWorkspace[] {
    return Array.from(this.byId.values())
  }

  /** `name` was asked for. Until `created`, it may or may not be there. */
  creating(name: string): void {
    this.unanswered.add(name)
  }

  created(name: string, id: string): ExpectedWorkspace {
    this.unanswered.delete(name)
    return this.add(id, Presence.THERE)
  }

  /** A listing shows `id`. False when nothing explains that. */
  listed({ id, name }: { readonly id: string; readonly name: string }): boolean {
    const known = this.byId.get(id)
    if (known) return known.presence !== Presence.GONE
    if (!this.unanswered.delete(name)) return false
    this.add(id, Presence.UNKNOWN)
    return true
  }

  /** The site's data was cleared: nothing has to be there any more. */
  cleared(): void {
    for (const workspace of this.byId.values()) {
      if (workspace.presence === Presence.THERE) workspace.presence = Presence.UNKNOWN
    }
  }

  private add(id: string, presence: Presence): ExpectedWorkspace {
    const workspace = new ExpectedWorkspace(id, presence)
    this.byId.set(id, workspace)
    return workspace
  }
}
