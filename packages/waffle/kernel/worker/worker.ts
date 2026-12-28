/// <reference lib="webworker" />
import { receive } from "./receive.ts"

onmessage = receive
