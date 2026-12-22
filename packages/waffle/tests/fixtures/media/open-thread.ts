import type { MediaConnection } from "../../../browser/media/protocol.js"
import { GuestMediaDriver } from "../../helpers/media-harness.js"

onmessage = ({ data }: MessageEvent<MediaConnection>) => {
  const driver = new GuestMediaDriver(data)
  const result = driver.open()
  driver.guest.detach()
  postMessage(result)
}
