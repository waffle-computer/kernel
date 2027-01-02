/** Faults in the TypeScript with which the page buries a Worker. */
import { Head } from "../../../../kernel/tables/store.ts"
import { fault, Source } from "../../lock/changes.ts"
import { LockProperty } from "../../lock/properties.ts"
import { OpenFilesProperty } from "./rules.ts"

const TAKES_OVER = `          undone = core.takeOver(worker)
          taken = true
        }
        return core.bury(worker)
`
/** The page crosses out in the undo list that names were moving, so the core doesn't close that word. It does so itself, but late. */
const TAKES_OVER_AND_CLOSES_LATE = `          const { words, at } = this
          const log = at.base + at.undo
          const count = Math.abs(words[at.base + ${Head.UNDO}]!)
          for (let i = log; i < log + count * 2; i += 2)
            if (words[i] === at.base + ${Head.MOVED}) words[i] = i
          undone = core.takeOver(worker)
          taken = true
        }
        core.bury(worker)
        const moved = this.at.base + ${Head.MOVED}
        if ((this.words[moved]! & 1) !== 0) this.words[moved] = this.words[moved]! + 1
        return true
`

export const openFileHostFaults = [
  // Whoever ended has opened the word, and at the end of the run it is closed. Only a look at the memory in between finds it.
  fault(
    "names-that-moved-closed-after-the-burial",
    LockProperty.SETTLED,
    Source.OWNER,
    TAKES_OVER,
    TAKES_OVER_AND_CLOSES_LATE,
  ),
  fault(
    "buried-before-it-is-gone",
    OpenFilesProperty.GONE,
    Source.BURIAL,
    "    if (!(await this.sees(gone))) return unburied()\n    return this.bury(number, started, undefined)\n",
    "    return this.bury(number, started, undefined)\n",
  ),
]
