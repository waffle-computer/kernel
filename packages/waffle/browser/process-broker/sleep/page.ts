import { MainImageAdmissionGate } from "./admission.js"
import { PageSleep } from "./lifecycle.js"

/** Everything the page needs once a program can sleep, loaded through `SleepComponent`. */
export function createPageSleep(host: ConstructorParameters<typeof PageSleep>[0]): PageSleep {
  host.admissions.open(MainImageAdmissionGate)
  return new PageSleep(host)
}
