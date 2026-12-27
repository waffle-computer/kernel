import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { KeptProperty } from "./rules.ts"

const { KERNEL } = Source
const { ANSWERS, END, LEFT, TOLD } = KeptProperty

export const faults = [
  fault(
    "kept-file-not-counted",
    END,
    KERNEL,
    "    this.addRef(file)\n    this.set(at, file + 1)\n    return file\n",
    "    this.set(at, file + 1)\n    return file\n",
  ),
  fault(
    "kept-file-let-go-and-still-open",
    LEFT,
    KERNEL,
    "      this.set(row + use, 0)\n      this.dropFile(file)\n",
    "      this.set(row + use, 0)\n",
  ),
  fault(
    "thread-leaves-with-the-file-of-its-call",
    LEFT,
    KERNEL,
    "    const process = rowOf(home)\n    this.releaseLocked(row)\n",
    "    const process = rowOf(home)\n",
  ),
  fault(
    "told-to-leave-and-not-called",
    TOLD,
    KERNEL,
    "this.set(at + P.Kill, why)\n      this.wakes.push(at + P.Wake)\n",
    "this.set(at + P.Kill, why)\n",
  ),
  fault(
    "called-and-not-told-to-leave",
    TOLD,
    KERNEL,
    "      if (before === 0 || (counts && before !== LEAVING)) this.set(at + P.Kill, why)\n",
    "      if (slot !== home && (before === 0 || (counts && before !== LEAVING))) this.set(at + P.Kill, why)\n",
  ),
  fault(
    "first-thread-is-over-and-takes-signals",
    PartProperty.TABLES,
    KERNEL,
    "    this.set(row + P.Blocked, ALL_SIGNALS)\n  }\n",
    "  }\n",
  ),
  // The same change as one for `pipe`. Here the thread that reads has to hear of the end at the right time.
  fault(
    "reader-told-of-the-end-too-early",
    ANSWERS,
    KERNEL,
    "    if (held === 0) {\n      if (words[row + I.Writers] === 0) return 0\n",
    "    if (words[row + I.Writers] === 0) return 0\n    if (held === 0) {\n",
  ),
]
