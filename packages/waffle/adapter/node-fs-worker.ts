import { installFilesystemWorker } from "../vfs/worker/entry.js"
import { nodeHostMounts } from "./node-host-mounts.js"

installFilesystemWorker({ hostDirectories: nodeHostMounts })
