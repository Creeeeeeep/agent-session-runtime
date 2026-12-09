#!/usr/bin/env node
/**
 * dsh-self-heal repair CLI — the pre-boot path.
 *
 * Use this when the app cannot start (BOM-crashed profile manifest) or when the
 * auth-cookie header already overflowed ("Web authentication failed" / HTTP 431).
 * The plugin inside DSH cannot help in those two states: a BOM'd profile never
 * loads plugins, and Chromium owns the cookie jar once the app is running.
 *
 * Usage:
 *   node tools/repair.mjs                # strip BOM from every profile manifest
 *   node tools/repair.mjs --dry-run      # report only
 *   node tools/repair.mjs --cookies      # also delete the desktop cookie jar (app must be closed)
 *   node tools/repair.mjs --cookies --dry-run
 */
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const doCookies = args.has('--cookies')

const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
const appData = process.env.APPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Roaming')

const report = { home, dryRun, manifests: [], cookies: null, ok: true }
const fail = (scope, error) => {
  report.ok = false
  report[scope] = report[scope] || []
  if (Array.isArray(report[scope])) report[scope].push({ error: String((error && error.message) || error) })
}

function profileRoots() {
  const roots = new Set([join(home, 'profiles')])
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir) roots.add(dirname(profileDir))
  return [...roots]
}

function stripBom(file) {
  const raw = readFileSync(file)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  if (!hasBom) return { file, status: 'clean' }
  const body = raw.subarray(3)
  let parsed
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (error) {
    return { file, status: 'bom-but-invalid-json', error: String(error.message || error) }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { file, status: 'bom-but-unexpected-json' }
  }
  if (dryRun) return { file, status: 'would-strip-bom', bytes: raw.length }

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backup = `${file}.bom-${stamp}.bak`
  copyFileSync(file, backup)
  const temp = `${file}.selfheal-cli-${process.pid}.tmp`
  writeFileSync(temp, body)
  renameSync(temp, file)
  JSON.parse(readFileSync(file).toString('utf8'))
  return { file, status: 'repaired', backup, bytesRemoved: 3 }
}

function scanManifests() {
  for (const root of profileRoots()) {
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const file = join(root, entry.name, 'package.json')
      try {
        if (!statSync(file).isFile()) continue
      } catch {
        continue
      }
      try {
        const result = stripBom(file)
        if (result.status !== 'clean') report.manifests.push(result)
      } catch (error) {
        report.manifests.push({ file, status: 'repair-failed', error: String(error.message || error) })
        fail('errors', error)
      }
    }
  }
}

function removeCookieJar() {
  const network = join(appData, '@deepseek-ai', 'dsh-desktop', 'Network')
  const targets = ['Cookies', 'Cookies-journal', 'Cookies-wal', 'Cookies-shm'].map((name) => join(network, name))
  const results = []
  for (const target of targets) {
    if (!existsSync(target)) continue
    const size = statSync(target).size
    if (dryRun) {
      results.push({ file: target, status: 'would-delete', bytes: size })
      continue
    }
    try {
      rmSync(target, { force: true })
      results.push({ file: target, status: 'deleted', bytes: size })
    } catch (error) {
      results.push({ file: target, status: 'locked', bytes: size, error: String(error.message || error) })
      report.ok = false
    }
  }
  report.cookies = results
}

try {
  scanManifests()
} catch (error) {
  fail('errors', error)
}
if (doCookies) {
  try {
    removeCookieJar()
  } catch (error) {
    report.cookies = []
    fail('cookies', error)
  }
}

console.log(JSON.stringify(report, null, 2))

const locked = Array.isArray(report.cookies) && report.cookies.some((entry) => entry.status === 'locked')
if (locked) {
  console.error('\nThe cookie jar is still locked by a running DSH/Chromium process.')
  console.error('Quit DSH completely (tray icon included), then run this command again.')
}
process.exitCode = report.ok ? 0 : 1
