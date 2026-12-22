/** The new kernel behind `Machine`. */
import "../combined/page.ts"
import type { Result } from "../combined/driver.ts"
import { type BootOptions, expose, type Machine, type Ran, type RunOptions, Storage } from "./machine.ts"

declare const lab: <T>(op: string, ...args: unknown[]) => Promise<T>
const DEFAULT_PAGES = 16_384
let volumes = 0
let booted: object

const machine: Machine = {
  name: "new",
  async boot({ storage, workers = 1, warm = workers, spread = "none", wait, pages = DEFAULT_PAGES }: BootOptions) {
    const volume = storage === Storage.OPFS ? { volume: `programs${volumes++}` } : {}
    booted = { workers, warm, pages, host: { spread }, guests: [], ...(wait && { wait }), ...volume }
    await lab("boot", booted)
  },
  async run({ shell, script, cwd, env, limitMs }: RunOptions): Promise<Ran> {
    const more = { argv: [`/usr/bin/${shell}`, "-c", script], cwd, env }
    let timer: ReturnType<typeof setTimeout> | undefined
    const hang = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), limitMs)))
    const result = await Promise.race([lab<Result>("sh", script, more), hang])
    clearTimeout(timer)
    if (result) return result
    const where = await lab<string>("whereabouts")
    await lab("boot", booted)
    return { out: "", err: `HANG ${where}`, status: -1, ms: limitMs }
  },
  put: (path, bytes, mode) => lab("put", path, bytes, mode),
  async state() {
    const [audit, counts, left, workers, disk] = await Promise.all([lab<string[]>("pageAudit"), lab<Record<string, number>>("counts"), lab<{ wrong: string[] } & Record<string, number>>("leftovers").catch(() => undefined), lab<number>("workers"), lab<Record<string, number>>("disk")])
    const { wrong = [], ...kept } = left ?? {}
    return { wrong: audit.concat(wrong), numbers: { ...counts, ...disk, ...(kept as Record<string, number>), workers } }
  },
  async dispose() {},
}
expose(machine)
