/// <reference lib="webworker" />
import { receive } from "./script/receive.ts"

onmessage = receive
