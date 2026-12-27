/**
 * Counts the connections to databases that this page has opened, or is about to, and hasn't closed. A Worker's end with it, and its Web
 * Lock says when that is.
 *
 * To delete a database would show them too. But WebKit can keep the connection of a Worker that ends in the moment in which it is
 * opened, and from then on it never answers whoever deletes that database, also from another page.
 */
export class Connections {
  private readonly opened = new Set<IDBOpenDBRequest>()
  private readonly open = IDBFactory.prototype.open
  private readonly close = IDBDatabase.prototype.close
  constructor() {
    const { opened, open, close } = this
    IDBFactory.prototype.open = function (...given) {
      const opening = open.apply(this, given)
      opened.add(opening)
      opening.addEventListener("error", () => opened.delete(opening))
      return opening
    }
    IDBDatabase.prototype.close = function () {
      close.call(this)
      for (const opening of opened) if (isFor(this, opening)) opened.delete(opening)
    }
  }
  /** The names of their databases. One that is still to come has none yet. */
  get left(): readonly string[] {
    return Array.from(this.opened, (opening) =>
      opening.readyState === "done" ? opening.result.name : "",
    )
  }
  end(): void {
    IDBFactory.prototype.open = this.open
    IDBDatabase.prototype.close = this.close
  }
}
const isFor = (database: IDBDatabase, opening: IDBOpenDBRequest): boolean =>
  opening.readyState === "done" && opening.result === database
