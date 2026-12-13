import type { HostDirectoryOptions } from "../vfs/hostfs/driver.js"
import { hostBusy, type HostMounts } from "../vfs/worker/host-mount.js"

async function openDirectory(path: string, options: HostDirectoryOptions) {
  const { HostDirectoryDriver } = await import("../vfs/hostfs/driver.js")
  return HostDirectoryDriver.open(path, options)
}

/** Reserve per kernel, including while the module loads and after a lazy detach. */
export function nodeHostMounts(open = openDirectory): HostMounts {
  let active: Promise<void> | undefined
  return {
    platform: process.platform,
    async mount(engine, spec, signal) {
      if (active) throw hostBusy()
      const slot = Promise.withResolvers<void>()
      active = slot.promise
      // A failed close stays reserved and drain reports its error.
      void active.then(
        () => {
          active = undefined
        },
        () => {},
      )
      let driver: Awaited<ReturnType<typeof open>> | undefined
      try {
        signal.throwIfAborted()
        const createMountPoint = spec.createMountPoint ?? true
        const parsed = await engine.prepareMount(spec.at, createMountPoint)
        signal.throwIfAborted()
        const owner = spec.owner
        driver = await open(spec.hostPath!, {
          readOnly: spec.readOnly ?? false,
          crossMounts: spec.crossMounts ?? false,
          ...(owner ? { owner: { uid: owner.uid, gid: owner.gid } } : {}),
          onRelease: slot.resolve,
        })
        signal.throwIfAborted()
        return await engine.mount(
          {
            at: spec.at,
            driver,
            createMountPoint,
            noexec: spec.noexec ?? false,
          },
          undefined,
          parsed,
        )
      } catch (error) {
        if (driver) await driver.release()
        else slot.resolve()
        throw error
      }
    },
    async drain() {
      await active
    },
  }
}
