/** What a page hears of the changes in one directory. */
import type { WatchBatch } from "../../../kernel/page/watch-batch.ts"
import type { Runtime } from "../../../runtime.ts"

const PATIENCE_MS = 10_000
/** The file that a test writes to know that everything before it was heard. */
const MARK = "mark"
type Filesystem = Runtime["filesystem"]

export class Heard {
  private readonly heard: string[] = []
  private readonly watch: ReturnType<Filesystem["watch"]>
  private marks = 0
  private constructor(
    private readonly filesystem: Filesystem,
    private readonly path: string,
  ) {
    this.watch = filesystem.watch(path, {
      recursive: false,
      onBatch: (batch) => this.hear(batch),
    })
  }
  /** The kernel knows of the watch when this is over. */
  static async on(filesystem: Filesystem, path: string): Promise<Heard> {
    const heard = new Heard(filesystem, path)
    const end = performance.now() + PATIENCE_MS
    while (heard.heard.length === 0) {
      if (performance.now() > end) throw new Error("nothing is heard of any change")
      await heard.mark()
      await Bun.sleep(1)
    }
    await heard.untilMark()
    return heard
  }
  private hear({ kind, events }: WatchBatch): void {
    if (kind !== "events") this.heard.push(kind)
    else for (const { type, name } of events) this.heard.push(`${type} ${name}`)
  }
  private mark(name = MARK): Promise<unknown> {
    return this.filesystem.writeFile(`${this.path}/${name}`, `${this.marks++}`)
  }
  /** All that came since the last time and before a change that is made now. */
  async untilMark(): Promise<string[]> {
    const last = `${MARK}-${this.marks}`
    await this.mark(last)
    const isMark = (each: string): boolean => each.endsWith(` ${last}`)
    const end = performance.now() + PATIENCE_MS
    while (!this.heard.some(isMark)) {
      if (performance.now() > end) throw new Error(`no ${last}, but ${this.heard.join(", ")}`)
      await Bun.sleep(1)
    }
    const all = this.heard.splice(0)
    return all.slice(0, all.findIndex(isMark)).filter((each) => !each.includes(` ${MARK}`))
  }
  close(): Promise<void> {
    this.watch.close()
    return this.watch.closed
  }
}
