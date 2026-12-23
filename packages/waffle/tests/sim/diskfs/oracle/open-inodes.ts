interface OpenInode {
  readonly holders: number
  /** The inode was surely there when the first of them came. */
  readonly isThere: boolean
}

/** What programs have open. A volume keeps such an inode when its last name goes. */
export class OpenInodes {
  private readonly open = new Map<bigint, OpenInode>()

  /** `isThere` tells whether nothing can have removed the inode yet. */
  hold(ino: bigint, isThere: () => boolean): void {
    const known = this.open.get(ino) ?? { holders: 0, isThere: isThere() }
    this.open.set(ino, { ...known, holders: known.holders + 1 })
  }

  letGo(ino: bigint): void {
    const { holders, isThere } = this.open.get(ino)!
    if (holders === 1) this.open.delete(ino)
    else this.open.set(ino, { holders: holders - 1, isThere })
  }

  /** The inodes that the volume has to keep now. */
  kept(): ReadonlySet<bigint> {
    const kept = Array.from(this.open).filter(([, { isThere }]) => isThere)
    return new Set(kept.map(([ino]) => ino))
  }

  /** Those of `kept` that no program let go of since. */
  stillKept(kept: ReadonlySet<bigint>): ReadonlySet<bigint> {
    return new Set(Array.from(kept).filter((ino) => this.open.has(ino)))
  }
}
