import "./deny.ts"
import { receiveDisk } from "../../../kernel/page/receive-disk.ts"

addEventListener("message", receiveDisk)
