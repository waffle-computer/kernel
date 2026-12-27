/** The disk Worker of the package, with a disk that a page can stop. */
import "./held-disk.ts"
import { receiveDisk } from "../../packages/waffle/kernel/page/receive-disk.ts"

addEventListener("message", receiveDisk)
