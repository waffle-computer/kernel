/** The origin's `localStorage`: every page of the origin sees one store. */
export class OriginLocalStorage implements Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "clear"
> {
  private readonly items = new Map<string, string>()

  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }

  removeItem(key: string): void {
    this.items.delete(key)
  }

  clear(): void {
    this.items.clear()
  }
}
