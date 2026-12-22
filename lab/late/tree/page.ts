/** A page with a volume that has more files than the tables have rows. */
import { figuresOf } from "./figures.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { System, type SystemOptions } from "../../combined/page.ts"
import { check } from "../../files/src/shared/check.ts"

let system: System | undefined

const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  /** Put a ready volume into the site's storage. */
  async copy(url: string, name: string) {
    const worker = new Worker("/disk-worker.js", { type: "module" })
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = ({ message }) => reject(new Error(message))
        worker.onmessage = ({ data }: MessageEvent<{ copied?: number; failed?: string }>) => (data.copied ? resolve(data.copied) : reject(new Error(data.failed ?? `not copied: ${JSON.stringify(data)}`)))
        worker.postMessage({ copy: url, name })
      })
    } finally {
      worker.terminate()
    }
  },
  async boot(options: SystemOptions) {
    await system?.stop()
    system = await System.boot({ guests: GUEST_NAMES.concat("late"), ...options })
  },
  figures: async () => figuresOf(system!.files.w),
  /** Every name and inode in the tables, and how many Workers there are. */
  async audit() {
    const { files } = system!
    if (!(await files.lock.takeAsync(5000))) return ["the lock stays taken"]
    files.lock.drop()
    return check(files).concat(await system!.audit())
  },
}
Object.assign(globalThis, {
  lab: (op: string, ...args: unknown[]): Promise<unknown> => (ops[op] ? ops[op](...(args as never[])) : system!.call(op, args)),
})
