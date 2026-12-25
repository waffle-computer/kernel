/** Which scripts a browser has asked for. An `import()` that fails doesn't say which file it was: that may be one that its script needs. */
const RESOURCE = "resource"
const SCRIPT = /\.[cm]?[jt]s$/

export class ScriptRequests {
  private readonly names = new Set<string>()
  private readonly observer: PerformanceObserver | undefined

  /** Those from `origin`, from now on until `stop()`. */
  constructor(private readonly origin: string) {
    // Not every host tells of them.
    if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes(RESOURCE)) return
    this.observer = new PerformanceObserver((list) => this.add(list.getEntries()))
    this.observer.observe({ type: RESOURCE })
  }
  get urls(): readonly URL[] {
    this.add(this.observer?.takeRecords() ?? [])
    return Array.from(this.names, (name) => new URL(name))
  }
  stop(): void {
    this.observer?.disconnect()
  }
  private add(entries: PerformanceEntryList): void {
    for (const { name } of entries) {
      const { origin, pathname } = new URL(name)
      if (origin === this.origin && SCRIPT.test(pathname)) this.names.add(name)
    }
  }
}
