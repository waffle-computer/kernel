/** What a page can't tell from a Worker that is only slow: the browser has ended it before its first word, and tells nobody. */
interface InPage {
  evaluate(work: (script: string) => void, script: string): Promise<unknown>
}
/** True in the page once that has happened. */
export const isSilenced = (): boolean => "isSilenced" in globalThis

/** It happens to the first Worker with this script that the page starts from now on. */
export const silenceFirst = (page: InPage, script: string): Promise<unknown> =>
  page.evaluate((silent) => {
    const Real = globalThis.Worker
    globalThis.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (new URL(url, location.href).pathname !== silent) return
        globalThis.Worker = Real
        this.terminate()
        Object.assign(globalThis, { isSilenced: true })
      }
    }
  }, script)
