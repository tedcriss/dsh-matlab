/**
 * Replacing what is already on disk, on the platforms this plugin runs on.
 *
 * Windows keeps an open file locked until the last handle closes, and a process
 * that was asked to stop is not necessarily gone by the time its file must be
 * replaced: the plugin closes its own children first, but the operating system
 * still needs a moment to release the executable or a file inside a watched
 * directory. A plain `rename()` therefore fails with `EPERM`/`EBUSY` for a
 * window of a few milliseconds, which is long enough to turn a working update
 * into "the new version could not be installed".
 *
 * So the two replacement shapes this plugin needs — a file, and a directory —
 * retry those specific errors for a bounded time and then give up with the
 * original cause. Nothing else is retried: a permission problem that persists
 * is a real answer, not a race.
 *
 * @module dsh-matlab/fs-replace
 */

import { rename, rm } from 'node:fs/promises'

/** How many times one replacement is attempted before the cause is reported. */
const ATTEMPTS = 20

/** How long to wait between attempts; the whole retry window is about 2 s. */
const RETRY_DELAY_MS = 100

/** Errors that mean "something still holds this path", not "you may not do this". */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Rename one path over another, retrying while the destination is busy.
 * @param source - the complete new file or directory.
 * @param destination - the path it replaces.
 */
export async function replacePath(source, destination) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination)
      return
    } catch (cause) {
      if (attempt >= ATTEMPTS || !BUSY_CODES.has(cause?.code)) throw cause
      await delay(RETRY_DELAY_MS)
    }
  }
}

/**
 * Remove a path, retrying while something still holds a file inside it.
 *
 * A retry re-runs the whole removal because `rm` may already have deleted part
 * of the tree; a second pass on what is left is what finishes the job.
 * @param path - the path to delete.
 */
export async function removePath(path) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true })
      return
    } catch (cause) {
      if (attempt >= ATTEMPTS || !BUSY_CODES.has(cause?.code)) throw cause
      await delay(RETRY_DELAY_MS)
    }
  }
}

/**
 * Replace a whole directory in two steps.
 *
 * The order matters and is the reason this is one call: a caller that removes
 * the old directory and then fails to rename would leave nothing behind.
 * @param source - the complete new directory.
 * @param destination - the directory it replaces.
 */
export async function replaceDirectory(source, destination) {
  await removePath(destination)
  await replacePath(source, destination)
}

/** Wait, without holding a reference that would keep the process alive. */
async function delay(ms) {
  await new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
