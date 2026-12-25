/** The cases of `repaired.ts` about files: what a caller may ask about them. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno } from "../core.ts"
import type { Cases } from "./findings.ts"
import { access } from "./programs.ts"

export const fileCases: Cases = {
  "nobody can ask for a right that isn't there, whether the file is there or not"(f) {
    const h = new Hand(false)
    for (const path of ["/etc/passwd", "/etc/missing"])
      for (const mode of [8, 15, -1])
        f.equal(`${path}, ${mode}`, access(h, path, mode), Errno.INVAL)
    f.equal("all that there are", access(h, "/bin/tool", 7), 0)
  },
}
