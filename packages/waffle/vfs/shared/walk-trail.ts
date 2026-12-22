import { isDotDot, joinPathComponents } from "../bytes.js"

const DOT_DOT = new Uint8Array([0x2e, 0x2e])

/**
 * The pathname of the place a walk has reached, spelled without its links. It goes only through
 * directories the walk went through, so the same caller can walk it again from the same start. An
 * absolute pathname would not do for a start below a directory that caller may not search.
 */
export class WalkTrail {
  private absolute = false
  private names: Uint8Array[] = []

  /** The walk starts, or a link takes it back to the root. */
  startAt(root: boolean): void {
    this.absolute = root
    this.names = []
  }

  enter(name: Uint8Array): void {
    this.names.push(name)
  }

  /** The walk took `..` to another directory: at the root it stays where it is. */
  climb(): void {
    const last = this.names.at(-1)
    if (last === undefined || isDotDot(last)) this.names.push(DOT_DOT)
    else this.names.pop()
  }

  /** The start itself is `.` and the root `/.`. A last `/` keeps asking for a directory. */
  spell(trailingSlash: boolean): Uint8Array {
    if (this.names.length === 0) return joinPathComponents([DOT_DOT.subarray(1)], this.absolute)
    const names = trailingSlash ? this.names.concat(new Uint8Array(0)) : this.names
    return joinPathComponents(names, this.absolute)
  }
}
