import "./deny.ts"
import { receiveDisk } from "../../../kernel/page/own/receive-disk.ts"

addEventListener("message", receiveDisk)
