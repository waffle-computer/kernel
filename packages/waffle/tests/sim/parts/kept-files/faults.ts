import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { KeptProperty } from "./rules.ts"

const { KERNEL } = Source
const { END, LEFT } = KeptProperty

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
    PartProperty.TABLES,
    KERNEL,
    "    const process = rowOf(home)\n    this.releaseLocked(row)\n",
    "    const process = rowOf(home)\n",
  ),
  fault(
    "told-to-leave-and-not-called",
    ThreadProperty.PROGRESS,
    KERNEL,
    "this.set(at + P.Kill, why)\n      this.wakes.push(at + P.Wake)\n",
    "this.set(at + P.Kill, why)\n",
  ),
]
