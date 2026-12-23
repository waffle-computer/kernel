/** Plays a scene with three Workers. In a page, and in Bun. */
import { SCENES } from "./scenes.ts"
import { type Order, type Report, Role, type Seen, type Stage } from "./worker.ts"

export interface Played { readonly scene: string; readonly changes: number; readonly seen: readonly Seen[] }
export const NAMES = Object.keys(SCENES)
const LOOKING = 2
/** The next report of a Worker. */
function next(worker: Worker): Promise<Report> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<Report>) => ("error" in data ? reject(new Error(data.error)) : resolve(data))
    worker.onerror = (event) => reject(new Error(event.message))
  })
}
export async function play(scene: string, ms: number, core: string | undefined, start: () => Worker): Promise<Played> {
  const workers = Array.from({ length: LOOKING + 1 }, start)
  const [changing, ...looking] = workers as [Worker, ...Worker[]]
  const tell = (worker: Worker, order: Order): void => worker.postMessage(order)
  try {
    const made = next(changing)
    tell(changing, { role: Role.CHANGE, scene, ms, core })
    const { stage } = (await made) as { stage: Stage }
    const over = next(changing)
    const seen = looking.map((worker, number) => {
      const report = next(worker)
      tell(worker, { role: Role.LOOK, scene, number, stage, core })
      return report as Promise<{ seen: Seen }>
    })
    const { changes } = (await over) as { changes: number }
    return { scene, changes, seen: (await Promise.all(seen)).map((report) => report.seen) }
  } finally {
    for (const worker of workers) worker.terminate()
  }
}
