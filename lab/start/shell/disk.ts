/// <reference lib="webworker" />
/** The disk Worker of a page whose shell is at a terminal: a new volume also gets the names of terminals, and Waffle OS's `/etc`. */
import "../../terminals/install.ts"
import { newStat, ROOT_INO } from "../../files/src/store.ts"
import { addDevices } from "../../terminals/devices.ts"
import { furnishing } from "../disk.ts"
import etc from "./etc.json"

furnishing.push(async (files) => {
  const encoder = new TextEncoder()
  const known = newStat()
  await addDevices(files)
  for (const [path, text] of Object.entries(etc.files)) {
    const bytes = encoder.encode(text)
    if (files.stat(ROOT_INO, `/${path}`, true, known) !== 0 || known.size !== bytes.length) files.putNow(`/${path}`, bytes)
  }
})
