import { System, VARIANTS } from "../shell/page.ts"
import { killScenario } from "./scenario.ts"

;(globalThis as any).runBench = async ({ variant = "home, given memory", workers = 12, condemn = 1, restMs = 60, seconds = 10 }) => {
  const system = await System.start({ ...VARIANTS[variant], workers, provable: true })
  const result = await killScenario({
    shared: system.shared,
    live: system.targets,
    start: (worker) => system.add(worker),
    shell: (script, times) => system.shell(script, times),
    condemn,
    restMs,
    seconds,
  })
  system.stop()
  return { variant, workers, condemn, restMs, ...result }
}
