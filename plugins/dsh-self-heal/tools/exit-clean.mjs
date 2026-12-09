#!/usr/bin/env node
/**
 * dsh-self-heal exit cleaner (pre-next-boot maintenance).
 *
 * The DSH desktop shell mints one `dsh-auth-<sha256(host:port)>` cookie per
 * launch, and the Host port is random, so the Chromium cookie jar only grows.
 * The jar cannot be opened while Chromium owns it, so this watcher waits until
 * both the Host process and the desktop shell have exited, then removes the
 * cookie store. The next launch starts with an empty jar and mints a fresh
 * cookie during its own auth handshake.
 *
 * Usage (spawned detached by index.js):
 *   node exit-clean.mjs <hostPid> <shellPid> <cookieStoreDir> <statusDir>
 *
 * The statusDir receives `exit-cleaner.log`; the exit code is informational
 * only because the process is detached.
 */

import { appendFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const [hostArg, shellArg, storeDir, statusDir] = process.argv.slice(2)
const hostPid = Number(hostArg)
const shellPid = Number(shellArg)
const POLL_MS = 2_000
const MAX_WAIT_MS = 12 * 60 * 60 * 1_000

const logPath = statusDir ? join(statusDir, 'exit-cleaner.log') : null

const log = (text) => {
  if (!logPath) return
  try {
    mkdirSync(statusDir, { recursive: true })
    appendFileSync(logPath, `${new Date().toISOString()} ${text}\n`)
  } catch {
    /* logging must not stop cleanup */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const FILES = ['Cookies', 'Cookies-journal', 'Cookies-wal', 'Cookies-shm']

const cleanup = () => {
  const removed = []
  for (const name of FILES) {
    try {
      unlinkSync(join(storeDir, name))
      removed.push(name)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        log(`could not remove ${name}: ${error?.code ?? error}`)
      }
    }
  }
  return removed
}

if (!Number.isInteger(hostPid) || !storeDir) {
  log(`invalid arguments: host=${hostArg} store=${storeDir}`)
  process.exit(2)
}

log(`watching host pid ${hostPid}, shell pid ${shellPid}`)
const deadline = Date.now() + MAX_WAIT_MS
while ((alive(hostPid) || alive(shellPid)) && Date.now() < deadline) {
  await sleep(POLL_MS)
}

// Chromium flushes the store right before it exits; give it a moment, then
// retry until the lock is released (or give up after 10 minutes).
const retryDeadline = Date.now() + 10 * 60 * 1_000
let removed = []
while (Date.now() < retryDeadline) {
  await sleep(1_500)
  removed = cleanup()
  if (removed.length > 0) break
}

if (removed.length > 0) {
  log(`removed ${removed.join(', ')} from ${storeDir}`)
  process.exit(0)
}
log(`nothing removed in ${storeDir} (already clean or still locked)`)
process.exit(0)
