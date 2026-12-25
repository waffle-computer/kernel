/** What the tests themselves know of the groups, in maps, without any table. */

/** Bytes of a memory. */
export interface Range {
  readonly at: number
  readonly bytes: number
}
export interface Area extends Range {
  readonly handle: number
  readonly memory: number
  /** How often each process holds it. */
  readonly holds: Map<number, number>
  isPinned: boolean
}
export interface Publication {
  readonly token: number
  readonly area: Area
  readonly topic: number
  readonly meta: number
  /** Nobody once the process has ended that made it. */
  owner: number | undefined
}
interface Group {
  readonly living: Set<number>
  /** Those that are over and may still write, and to which places. */
  readonly lost: Map<number, Range[]>
}
const overlaps = (one: Range, other: Range): boolean =>
  one.at < other.at + other.bytes && other.at < one.at + one.bytes

export class Books {
  readonly groups = new Map<number, Group>()
  readonly memoryOf = new Map<number, number>()
  readonly pages = new Map<number, Range[]>()
  readonly areas = new Map<number, Area>()
  readonly publications = new Map<number, Publication>()
  readonly runners = new Map<number, number>()
  /** Every handle that there ever was. */
  private readonly named = new Set<number>()

  groupOf(slot: number): Group {
    return this.groups.get(this.memoryOf.get(slot)!)!
  }
  isMember(slot: number): boolean {
    return this.memoryOf.has(slot) && this.groupOf(slot).living.has(slot)
  }
  isLost(slot: number): boolean {
    return this.memoryOf.has(slot) && !this.isMember(slot)
  }
  enter(slot: number, memory: number): void {
    const group = this.groups.get(memory) ?? { living: new Set(), lost: new Map() }
    this.groups.set(memory, group)
    group.living.add(slot)
    this.memoryOf.set(slot, memory)
    this.pages.set(slot, [])
  }
  /** What processes have for themselves in a memory, also those that are over and may still write. */
  ownIn(memory: number): Range[] {
    return Array.from(this.memoryOf)
      .filter(([, of]) => of === memory)
      .flatMap(([slot]) => this.pages.get(slot)!)
  }
  /** All that is in use in a memory. */
  rangesIn(memory: number): Range[] {
    return this.ownIn(memory).concat(this.areasIn(memory))
  }
  areasIn(memory: number): Area[] {
    return Array.from(this.areas.values()).filter((area) => area.memory === memory)
  }
  /** A line when somebody else has this range, or may still write to it. */
  taken(memory: number, range: Range): string | undefined {
    const other = this.rangesIn(memory).find((one) => overlaps(one, range))
    if (other) return `${range.bytes} bytes at ${range.at} are in use from ${other.at} on`
    for (const [slot, known] of this.groups.get(memory)!.lost)
      if (known.some((one) => overlaps(one, range)))
        return `process ${slot} may still write to the ${range.bytes} bytes at ${range.at}`
    return undefined
  }
  /** A line when something had this number before. */
  name(handle: number): string | undefined {
    if (this.named.has(handle)) return `handle ${handle} comes again`
    this.named.add(handle)
    return undefined
  }
  isWanted(area: Area): boolean {
    const isPublished = Array.from(this.publications.values()).some((one) => one.area === area)
    const isPinned = area.isPinned && this.groups.get(area.memory)!.living.size > 0
    return area.holds.size > 0 || isPublished || isPinned
  }
  /** Forgets the areas that nobody wants. */
  settle(): void {
    for (const area of this.areas.values()) if (!this.isWanted(area)) this.areas.delete(area.handle)
  }
  /** Whoever is over learns of every pin, because programs tell each other of these in the memory. */
  pin(area: Area): void {
    area.isPinned = true
    for (const known of this.groups.get(area.memory)!.lost.values()) known.push(area)
  }
  over(slot: number): void {
    const memory = this.memoryOf.get(slot)!
    const group = this.groups.get(memory)!
    if (!group.living.delete(slot)) return
    // It knows all that was there, also what is only there because others may write to it.
    group.lost.set(slot, this.rangesIn(memory).concat(Array.from(group.lost.values()).flat()))
    for (const { holds } of this.areas.values()) holds.delete(slot)
    for (const publication of this.publications.values()) {
      if (publication.area.memory !== memory) continue
      if (publication.owner === slot) publication.owner = undefined
      if (group.living.size === 0) this.publications.delete(publication.token)
    }
    this.settle()
  }
  gone(slot: number): void {
    const memory = this.memoryOf.get(slot)!
    const { living, lost } = this.groups.get(memory)!
    lost.delete(slot)
    this.memoryOf.delete(slot)
    this.pages.delete(slot)
    this.runners.delete(slot)
    if (living.size + lost.size === 0) this.groups.delete(memory)
  }
}
