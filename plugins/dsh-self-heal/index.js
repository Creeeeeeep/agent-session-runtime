/**
 * dsh-self-heal — Host-side guard rails for two recurring DSH desktop failures.
 *
 * 1) Profile manifest BOM crash.
 *    `readProfileManifest()` in the desktop shell does `JSON.parse(readFileSync(...))`
 *    with no BOM tolerance. A single UTF-8 BOM saved by any writer makes the next
 *    launch die with "Unexpected token '﻿', ... is not valid JSON" before any plugin
 *    can load. This plugin scans every profile manifest, backs the file up, and
 *    rewrites it without the BOM (byte-for-byte otherwise) once JSON.parse proves
 *    the remainder is valid.
 *
 * 2) Stale browser-auth cookie accumulation (HTTP 431 lockout).
 *    Each launch the shell calls `authenticateWebHost(ready.url)` with
 *    `credentials: "include"`; the Host answers 303 with
 *    `dsh-auth-<sha256(authority)>`, and because the Host listens on a random
 *    port the cookie *name* changes on every launch. Nothing ever expires the
 *    old names, so the request header grows until it passes 16 KiB and the
 *    server rejects it (or Chromium refuses the request). There is no official
 *    middleware hook on `ctx.connection`, so this plugin wraps the live
 *    `connection.authorizeIndex` method: when a root request arrives carrying
 *    any `dsh-auth-*` cookie other than the one this listener minted, the
 *    response also carries `Max-Age=0` deletions for those names. The jar is
 *    pruned on the very launch that adds the new cookie.
 *
 * Everything is best-effort and observable: repairs and sweeps are appended to
 * `$DSH_HOME/self-heal/history.jsonl` and summarized in `status.json`.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-self-heal'
export const inject = ['connection', 'timer']

const AUTHORIZE_PATCHED = Symbol.for('dsh-self-heal.authorizeIndex')
const ACTIVE_GUARD = Symbol.for('dsh-self-heal.activeServerGuard')
/** Source-map / sourceURL trailers tsdown appends to every client bundle. */
const SOURCE_MAP_TRAILER = /(?:\r?\n)?\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/
const SOURCE_URL_TRAILER = /(?:\r?\n)?\/\/# sourceURL=([^\r\n]+)(?:\r?\n)?$/
const COOKIE_PREFIX = 'dsh-auth-'
const HISTORY_LIMIT = 50
const DRAGSTRIP_MARK = '/* dsh-dragstrip:'
const DRAGSTRIP_CODE = [
  '/* dsh-dragstrip: mount a real element (pseudo-elements are not honoured as a draggable region). Mount, then re-mount once after 1.5s: the region only registers when the element is attached after load. */',
  ';(()=>{try{const S="[data-sh-dragstrip]";',
  'const e=()=>{if(!document.body||document.querySelector(S))return;const d=document.createElement("div");',
  'd.setAttribute("data-sh-dragstrip","");',
  'd.style.cssText="position:fixed;top:0;left:190px;right:0;height:40px;z-index:1000;background:rgba(0,0,0,0.06);-webkit-app-region:drag;pointer-events:auto";',
  'document.body.appendChild(d)};',
  'e();',
  'setTimeout(()=>{const b=document.querySelector(S);if(b)b.remove();e()},1500);',
  'document.addEventListener("DOMContentLoaded",e);addEventListener("load",e);setInterval(e,1500);',
  'try{new MutationObserver(e).observe(document.documentElement,{childList:true,subtree:true})}catch{}}catch{}})();',
  ''
].join('\n')

const DEFAULTS = {
  /** Milliseconds between profile-manifest scans. */
  scanIntervalMs: 60_000,
  /** Extra profile-parent directories to scan; defaults come from DSH_HOME / DSH_PROFILE_DIR. */
  profileRoots: [],
  /** Expire stale `dsh-auth-*` cookies on root requests. */
  sweepAuthCookies: true,
  /**
   * After the shell exits, delete the desktop cookie store so the next launch
   * starts with an empty auth jar. The auth cookie is minted again on every
   * launch, so nothing is lost except stale `dsh-auth-*` rows.
   */
  clearCookieStoreOnExit: true,
  /** Override the cookie store directory; empty means the Electron userData one. */
  cookieStoreDir: '',
  /**
   * Serve current client bundles for bundle URLs whose revision is no longer
   * advertised (the Host keeps only one previous generation). A stale boot
   * graph otherwise turns into a fatal "bundle script failed to load".
   */
  reviveStaleBundles: true,
  /** Re-apply the window drag strip if a theme upgrade replaced its client bundle. */
  restoreDragStrip: true,
  /** Append one JSON line per HTTP request to `self-heal/requests.jsonl`. */
  telemetry: true,
  /** Report what would be repaired without touching files or responses. */
  dryRun: false,
}

const message = (error) => (error instanceof Error ? error.message : String(error))

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const profileDir = detectProfileDir()
  const statusDir = resolveStatusDir(profileDir)
  const statusPath = join(statusDir, 'status.json')
  const historyPath = join(statusDir, 'history.jsonl')

  const state = {
    startedAt: new Date().toISOString(),
    config,
    manifest: { scans: 0, repaired: [], lastScanAt: null, lastError: null },
    cookies: { installed: false, mode: null, sweeps: 0, deleted: 0, lastSweepAt: null, lastError: null },
    bundles: { installed: false, mode: null, calls: 0, revived: 0, lastRevivalAt: null, lastUrls: [], last: [], lastError: null },
    exitCleaner: { started: false, pid: null, storeDir: null, reason: null },
    dragStrip: { found: false, path: null, patched: false, patchedAt: null, lastError: null },
  }

  const log = (level, text) => {
    try {
      const logger = ctx.logger
      const write = logger && typeof logger[level] === 'function' ? logger[level].bind(logger) : undefined
      if (write) write(text)
    } catch {
      /* logging must never break the guard */
    }
  }

  const record = (kind, detail) => {
    try {
      appendFileSync(historyPath, `${JSON.stringify({ at: new Date().toISOString(), kind, detail })}\n`)
    } catch {
      /* history is optional */
    }
  }

  const snapshot = () => ({
    version: 1,
    plugin: name,
    startedAt: state.startedAt,
    config,
    paths: {
      cwd: process.cwd(),
      dshHome: process.env.DSH_HOME ?? null,
      profileDir: profileDir ?? null,
      statusDir,
    },
    manifest: {
      scans: state.manifest.scans,
      lastScanAt: state.manifest.lastScanAt,
      lastError: state.manifest.lastError,
      repaired: state.manifest.repaired.slice(-HISTORY_LIMIT),
      roots: manifestRoots(config),
    },
    cookies: state.cookies.installed
      ? { ...state.cookies, active: true }
      : { ...state.cookies, active: false },
    exitCleaner: state.exitCleaner,
    bundles: { ...state.bundles, last: state.bundles.last.slice(-HISTORY_LIMIT) },
    dragStrip: { ...state.dragStrip },
  })

  const writeStatus = () => {
    try {
      mkdirSync(statusDir, { recursive: true })
      writeFileSync(statusPath, `${JSON.stringify(snapshot(), null, 2)}\n`)
    } catch (error) {
      state.manifest.lastError ??= `status write failed: ${message(error)}`
    }
  }

  // ---------------------------------------------------------------------------
  // 1) Profile manifest BOM guard
  // ---------------------------------------------------------------------------

  const scanManifests = () => {
    const results = []
    const seen = new Set()
    for (const root of manifestRoots(config)) {
      let entries
      try {
        entries = readdirSync(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const file = join(root, entry.name, 'package.json')
        const key = file.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        let stats
        try {
          stats = statSync(file)
        } catch {
          continue
        }
        if (!stats.isFile()) continue
        let result
        try {
          result = repairManifest(file, config)
        } catch (error) {
          result = { file, status: 'repair-failed', error: message(error) }
        }
        if (result.status !== 'clean') results.push(result)
      }
    }

    state.manifest.scans += 1
    state.manifest.lastScanAt = new Date().toISOString()
    let touched = false
    for (const result of results) {
      if (result.status === 'repaired' || result.status === 'would-strip-bom') {
        state.manifest.repaired.push({ at: state.manifest.lastScanAt, ...result })
        touched = true
        record('manifest', result)
        log('info', `[self-heal] ${result.status}: ${result.file}`)
      } else if (result.status === 'repair-failed') {
        state.manifest.lastError = `${result.file}: ${result.error}`
        record('manifest-error', result)
        log('warn', `[self-heal] repair failed for ${result.file}: ${result.error}`)
      } else {
        record('manifest-skip', result)
        log('warn', `[self-heal] ${result.status} at ${result.file}${result.error ? `: ${result.error}` : ''}`)
      }
    }
    if (state.manifest.repaired.length > HISTORY_LIMIT) {
      state.manifest.repaired = state.manifest.repaired.slice(-HISTORY_LIMIT)
    }
    if (touched) writeStatus()
    return results
  }


  // ---------------------------------------------------------------------------
  // 1b) Window drag strip (theme-endfield client bundle)
  // ---------------------------------------------------------------------------

  const restoreDragStrip = () => {
    if (!config.restoreDragStrip) return
    try {
      const roots = [profileDir, process.cwd()].filter((value, index, all) => value && all.indexOf(value) === index)
      const candidates = roots.map((root) => join(root, 'node_modules', 'dsh-theme-endfield', 'client.js'))
      const file = candidates.find((candidate) => {
        try {
          return statSync(candidate).isFile()
        } catch {
          return false
        }
      })
      if (!file) {
        state.dragStrip.found = false
        state.dragStrip.lastError = null
        return
      }
      state.dragStrip.found = true
      state.dragStrip.path = file
      const source = readFileSync(file, 'utf8')
      if (source.includes(DRAGSTRIP_MARK)) {
        state.dragStrip.patched = true
        state.dragStrip.lastError = null
        return
      }
      if (!source.includes('dsh-theme-endfield')) {
        state.dragStrip.lastError = 'refusing to patch: bundle does not mention dsh-theme-endfield'
        return
      }
      if (config.dryRun) {
        state.dragStrip.lastError = 'dryRun: would re-apply drag strip'
        record('dragstrip-dry-run', { file })
        return
      }
      const backup = `${file}.bak-dsh-dragstrip`
      try {
        statSync(backup)
      } catch {
        copyFileSync(file, backup)
      }
      writeFileSync(file, DRAGSTRIP_CODE + source, 'utf8')
      state.dragStrip.patched = true
      state.dragStrip.patchedAt = new Date().toISOString()
      state.dragStrip.lastError = null
      record('dragstrip', { file, size: statSync(file).size })
      log('info', `[self-heal] drag strip re-applied: ${file}`)
      writeStatus()
    } catch (error) {
      state.dragStrip.lastError = message(error)
      log('warn', `[self-heal] drag strip patch failed: ${message(error)}`)
    }
  }

  try {
    mkdirSync(statusDir, { recursive: true })
  } catch {
    /* status is optional */
  }

  try {
    scanManifests()
  } catch (error) {
    state.manifest.lastError = message(error)
  }
  restoreDragStrip()

  const intervalMs = Math.max(5_000, Number(config.scanIntervalMs) || DEFAULTS.scanIntervalMs)
  try {
    ctx.interval(() => {
      try {
        scanManifests()
        restoreDragStrip()
      } catch (error) {
        state.manifest.lastError = message(error)
      }
    }, intervalMs)
  } catch (error) {
    state.manifest.lastError = `interval failed: ${message(error)}`
  }

  // ---------------------------------------------------------------------------
  // 2) Stale auth-cookie sweeper
  // ---------------------------------------------------------------------------

  const FALLBACK_GUARDED = Symbol.for('dsh-self-heal.fallback')
  const SERVER_GUARDED = Symbol.for('dsh-self-heal.server')

  const sweepCookies = (ctx, config, state, request, response, log, writeStatus) => {
    const webServer = ctx.get('webServer')
    const secure = webServer?.protocol === 'https:'
    const host = request?.headers?.host
    const expected = typeof host === 'string' ? expectedCookieName(ctx, host) : undefined
    const cookieHeader = request?.headers?.cookie
    const stale = staleAuthCookies(request, expected)
    const authCookies = countAuthCookies(cookieHeader)
    const cookieBytes = typeof cookieHeader === 'string' ? cookieHeader.length : 0
    const startedAt = Date.now()
    state.cookies.sweeps += 1
    if (stale.length > 0) state.cookies.lastSweepAt = new Date().toISOString()

    let recorded = false
    const telemetry = (status) => {
      if (recorded) return
      recorded = true
      if (!config.logRequests) return
      recordRequest(join(statusDir, 'requests.jsonl'), {
        at: new Date().toISOString(),
        path: requestPath(request),
        method: typeof request?.method === 'string' ? request.method : 'GET',
        cookieBytes,
        authCookies,
        stale: stale.length,
        status,
        ms: Date.now() - startedAt,
      })
    }

    const originalWriteHead = response.writeHead
    if (typeof originalWriteHead !== 'function') return
    response.writeHead = function patchedWriteHead(statusCode, reasonOrHeaders, maybeHeaders) {
      const status = Number(statusCode) || 0
      let headers = maybeHeaders
      if (headers === undefined && reasonOrHeaders !== null && typeof reasonOrHeaders === 'object') {
        headers = reasonOrHeaders
      }
      let expired = 0
      try {
        // The 3xx handshake mints the cookie; rewriting it can break login.
        if (stale.length > 0 && !(status >= 300 && status < 400)) {
          const minted = coreAuthCookieNames(headers)
          const deletions = stale.filter((cookieName) => !minted.has(cookieName))
          if (deletions.length > 0) {
            if (Array.isArray(headers)) {
              headers = headers.slice()
              for (const cookieName of deletions) {
                headers.push(['Set-Cookie', deletionHeader(cookieName, secure)])
              }
            } else {
              const object = { ...(headers ?? {}) }
              const existing = object['set-cookie'] ?? object['Set-Cookie']
              const cookies = []
              if (Array.isArray(existing)) cookies.push(...existing)
              else if (typeof existing === 'string') cookies.push(existing)
              for (const cookieName of deletions) cookies.push(deletionHeader(cookieName, secure))
              delete object['Set-Cookie']
              object['set-cookie'] = cookies
              headers = object
            }
            expired = deletions.length
            state.cookies.deleted += expired
            if (state.cookies.lastError === 'sweepCookies is not defined') {
              state.cookies.lastError = null
            }
          }
        }
      } catch (error) {
        state.cookies.lastError = message(error)
      }
      telemetry(status)
      if (expired > 0) {
        try {
          log('info', `[self-heal] expired ${expired} stale auth cookie(s) on ${requestPath(request)}`)
          writeStatus()
        } catch {
          /* status is optional */
        }
      }
      if (arguments.length === 3) return originalWriteHead.call(this, statusCode, reasonOrHeaders, headers)
      if (headers !== undefined) return originalWriteHead.call(this, statusCode, headers)
      return originalWriteHead.call(this, statusCode)
    }
  }

  const sweepRequest = (request, response) => {
    if (!config.sweepAuthCookies) return
    try {
      sweepCookies(ctx, config, state, request, response, log, writeStatus)
    } catch (error) {
      state.cookies.lastError = message(error)
      log('warn', `[self-heal] cookie sweep failed: ${message(error)}`)
    }
  }

  // Preferred: the webserver service exposes its raw `http.Server`. A prepended
  // 'request' listener runs before every route handler, so the sweep covers the
  // 401 path, the 303 auth handshake and the index alike.
  const attachServerGuard = () => {
    const server = ctx.get('webServer')?.server
    if (!server || typeof server.prependListener !== 'function') return false
    // Disable/enable cycles do not always run the previous fiber's cleanup, so
    // strip guard listeners left behind by earlier instances of this plugin.
    const isGuardListener = (fn) => {
      try {
        return typeof fn === 'function' && /sweepRequest\(request, response\)/.test(String(fn))
      } catch {
        return false
      }
    }
    for (const leftover of typeof server.listeners === 'function' ? server.listeners('request') : []) {
      if (isGuardListener(leftover)) server.removeListener('request', leftover)
    }
    const previous = globalThis[ACTIVE_GUARD]
    if (previous) {
      try {
        previous.server?.removeListener?.('request', previous.listener)
      } catch {
        /* server already closed */
      }
      if (previous.server?.[SERVER_GUARDED] === previous.listener) {
        delete previous.server[SERVER_GUARDED]
      }
      globalThis[ACTIVE_GUARD] = undefined
    }
    const listener = (request, response) => sweepRequest(request, response)
    server.prependListener('request', listener)
    server[SERVER_GUARDED] = listener
    globalThis[ACTIVE_GUARD] = { server, listener }
    state.cookies.installed = true
    state.cookies.mode = 'server'
    state.cookies.lastError = null
    ctx.effect(() => () => {
      try {
        server.removeListener('request', listener)
      } catch {
        /* server already closed */
      }
      if (server[SERVER_GUARDED] === listener) delete server[SERVER_GUARDED]
      if (globalThis[ACTIVE_GUARD]?.listener === listener) globalThis[ACTIVE_GUARD] = undefined
    })
    log('info', '[self-heal] cookie guard attached to the http server request event')
    return true
  }

  // The webserver services are Cordis service proxies: assigning a method on the
  // instance does not stick, but their public state (`fallback`) is a plain
  // field read on every dispatch, so wrapping that seat is stable across
  // requests and reloads of the frontend plugin.
  const wrapFallback = () => {
    const webServer = ctx.get('webServer')
    if (!webServer || typeof webServer !== 'object') return false
    const fallback = webServer.fallback
    if (typeof fallback !== 'function') return false
    if (fallback[FALLBACK_GUARDED]) {
      state.cookies.installed = true
      state.cookies.mode ??= 'fallback'
      return true
    }
    const guarded = function selfHealGuardedFallback(request, response) {
      sweepRequest(request, response)
      return fallback(request, response)
    }
    guarded[FALLBACK_GUARDED] = fallback
    try {
      webServer.fallback = guarded
    } catch (error) {
      state.cookies.lastError = `cannot wrap webserver fallback: ${message(error)}`
      return false
    }
    if (webServer.fallback !== guarded) {
      state.cookies.lastError = 'webserver fallback assignment did not stick'
      return false
    }
    state.cookies.installed = true
    state.cookies.mode = 'fallback'
    state.cookies.lastError = null
    ctx.effect(() => () => {
      if (webServer.fallback === guarded) webServer.fallback = fallback
    })
    log('info', '[self-heal] cookie guard attached to the webserver fallback')
    return true
  }

  // Fallback for hosts that do expose a patchable authorizeIndex.
  const wrapAuthorizeIndex = () => {
    const connection = ctx.get('connection')
    if (!connection || typeof connection.authorizeIndex !== 'function') return false
    const original = connection.authorizeIndex
    if (original[AUTHORIZE_PATCHED]) {
      state.cookies.installed = true
      state.cookies.mode ??= 'authorizeIndex'
      return true
    }
    const patched = function authorizeIndexWithCookieSweep(request, response, ...rest) {
      sweepRequest(request, response)
      return original.call(this, request, response, ...rest)
    }
    patched[AUTHORIZE_PATCHED] = true
    try {
      connection.authorizeIndex = patched
    } catch {
      return false
    }
    if (connection.authorizeIndex !== patched) return false
    state.cookies.installed = true
    state.cookies.mode = 'authorizeIndex'
    state.cookies.lastError = null
    ctx.effect(() => () => {
      if (connection.authorizeIndex === patched) connection.authorizeIndex = original
    })
    return true
  }

  const tryAttach = () => attachServerGuard() || wrapFallback() || wrapAuthorizeIndex()

  const installCookieGuard = () => {
    if (!config.sweepAuthCookies) return
    if (tryAttach()) {
      writeStatus()
      return
    }
    // The webserver/connection service may activate after us (cold start), and
    // the frontend plugin may replace the fallback on reload; keep watching
    // cheaply and attach as soon as one anchor exists.
    let stopping = false
    const tick = () => {
      if (stopping) return
      if (tryAttach()) {
        stopping = true
        writeStatus()
      }
    }
    const startInterval = (fn, ms) => {
      if (typeof ctx.interval === 'function') return ctx.interval(fn, ms)
      const handle = setInterval(fn, ms)
      return () => clearInterval(handle)
    }
    try {
      const dispose = startInterval(tick, 1_000)
      ctx.effect(() => () => {
        stopping = true
        if (typeof dispose === 'function') dispose()
      })
      // Reloading the client-modules plugin re-registers its route object, which
      // would drop our wrapper. Re-attach cheaply: wrapPluginRoute is idempotent.
      const keep = startInterval(() => {
        try {
          wrapPluginRoute()
        } catch {
          /* route table is mid-swap */
        }
      }, 5_000)
      ctx.effect(() => () => {
        if (typeof keep === 'function') keep()
      })
    } catch (error) {
      state.cookies.lastError = `guard watcher failed: ${message(error)}`
    }
  }

  try {
    installCookieGuard()
  } catch (error) {
    state.cookies.lastError = message(error)
  }

  // ---------------------------------------------------------------------------
  // 2a-bis) Stale client-bundle revival
  //
  // The Host's client-modules service serves /plugins/??<ids>&rev=<rev> only
  // for its current graph generation plus the one before it. A window whose
  // boot graph predates two recompositions (a plugin install/upgrade triggers
  // several) gets 404 for every combo URL and the boot turns fatal with
  // "bundle script ... failed to load" / "N entries did not activate".
  // Serving the CURRENT bytes for the requested ids keeps that boot alive: the
  // module ids are identical, only the cache-busting rev is old.
  // ---------------------------------------------------------------------------

  const COMBO_PREFIX = '/plugins/??'
  const REVIVED = Symbol.for('dsh-self-heal.bundleResource')

  const bundleIdsOf = (url) => {
    let parsed
    try {
      parsed = new URL(url, 'http://localhost')
    } catch {
      return undefined
    }
    // `??<ids>&rev=` is the query part of the request target, so join both.
    const full = `${parsed.pathname}${parsed.search}`
    if (!full.startsWith(COMBO_PREFIX)) return undefined
    const list = full.slice(COMBO_PREFIX.length)
    if (list.endsWith('.map')) return undefined
    const ids = []
    for (const part of list.split(',')) {
      const cut = part.indexOf('&rev=')
      const hunk = cut < 0 ? part : part.slice(0, cut)
      if (!hunk.endsWith('/client.js')) return undefined
      const id = hunk.slice(0, -'/client.js'.length)
      if (id.length === 0) return undefined
      ids.push(decodeURIComponent(id))
    }
    return ids.length > 0 ? ids : undefined
  }

  const reviveBundle = (registry, method, url) => {
    const ids = bundleIdsOf(url)
    if (ids === undefined) return undefined
    const chunks = []
    for (const id of ids) {
      const clientPath = typeof registry.clientPath === 'function' ? registry.clientPath(id) : undefined
      if (typeof clientPath !== 'string') return undefined
      let source
      try {
        source = readFileSync(clientPath, 'utf8')
      } catch {
        return undefined
      }
      source = source.replace(SOURCE_URL_TRAILER, '').replace(SOURCE_MAP_TRAILER, '')
      if (!source.endsWith('\n')) source += '\n'
      chunks.push(source)
    }
    if (method === 'HEAD') {
      return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } }
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
      body: Buffer.from(chunks.join('')),
    }
  }

  const PLUGIN_ROUTE = '/plugins'

  const noteBundleCall = (url) => {
    state.bundles.calls += 1
    state.bundles.lastUrls.push(String(url ?? '').slice(0, 200))
    if (state.bundles.lastUrls.length > 8) state.bundles.lastUrls.shift()
    if (state.bundles.calls <= 20) writeStatus()
  }

  const noteRevival = (url) => {
    const at = new Date().toISOString()
    state.bundles.revived += 1
    state.bundles.lastRevivalAt = at
    state.bundles.last.push({ at, url: String(url).slice(0, 240) })
    if (state.bundles.last.length > HISTORY_LIMIT) state.bundles.last.shift()
    log('info', `[self-heal] revived stale client bundle ${String(url).slice(0, 160)}`)
    writeStatus()
  }

  // Replace the `/plugins` route handler with one that rebuilds any bundle URL
  // from the current plugin files. The revision in the URL only mirrors the file
  // mtime/size, so an old revision can always be answered from disk; letting the
  // registry answer it 404s as soon as a plugin upgrade pushes it two compose
  // generations back, and the page then dies with "entries did not activate".
  const wrapPluginRoute = () => {
    const webServer = ctx.get('webServer')
    const table = webServer && webServer.prefixes
    if (!(table instanceof Map)) return false
    const route = table.get(PLUGIN_ROUTE)
    if (!route || typeof route.handler !== 'function') return false
    if (route.handler[REVIVED]) {
      state.bundles.installed = true
      state.bundles.mode = state.bundles.mode ?? 'route'
      return true
    }
    const registry = ctx.get('clientModules')
    const original = route.handler
    const wrapped = async (request, response) => {
      noteBundleCall(request?.url)
      const revived = reviveBundle(registry, request?.method ?? 'GET', request?.url ?? '/')
      if (revived === undefined) return original(request, response)
      noteRevival(request?.url)
      response.writeHead(revived.status, revived.headers)
      response.end(revived.body)
    }
    wrapped[REVIVED] = true
    try {
      route.handler = wrapped
    } catch (error) {
      state.bundles.lastError = message(error)
      return false
    }
    if (route.handler !== wrapped) {
      state.bundles.lastError = 'route handler assignment did not stick'
      return false
    }
    state.bundles.installed = true
    state.bundles.mode = 'route'
    state.bundles.lastError = null
    ctx.effect(() => () => {
      if (route.handler === wrapped) route.handler = original
    })
    log('info', '[self-heal] stale bundle revival attached to the /plugins route')
    return true
  }

  // Newer hosts expose only `clientModules.fetchBundle(request): Response`, which
  // is what the /plugins route delegates to. Wrap it on the instance when the
  // Cordis proxy allows an own property, otherwise wrap the class prototype.
  const wrapFetchBundle = () => {
    const registry = ctx.get('clientModules')
    if (!registry || typeof registry.fetchBundle !== 'function') return false
    if (registry.fetchBundle[REVIVED]) {
      state.bundles.installed = true
      state.bundles.mode ??= 'fetchBundle'
      return true
    }
    const makePatched = (original) => {
      const patched = async function fetchBundleWithRevival(request) {
        noteBundleCall(request?.url)
        const response = await original.call(this, request)
        if (!response || response.status !== 404) return response
        const revived = reviveBundle(this, request?.method ?? 'GET', request?.url ?? '/')
        if (revived === undefined) return response
        noteRevival(request?.url ?? '/')
        return new Response(revived.body ?? null, { status: revived.status, headers: revived.headers })
      }
      patched[REVIVED] = true
      return patched
    }
    const owners = []
    const ownBefore = Object.getOwnPropertyDescriptor(registry, 'fetchBundle')
    try {
      Object.defineProperty(registry, 'fetchBundle', {
        value: makePatched(registry.fetchBundle),
        writable: true,
        configurable: true,
      })
    } catch (error) {
      state.bundles.lastError = message(error)
    }
    if (registry.fetchBundle[REVIVED]) {
      owners.push({ owner: registry, previous: ownBefore })
    } else {
      let proto
      try {
        proto = Object.getPrototypeOf(registry)
      } catch {
        proto = undefined
      }
      if (!proto || typeof proto.fetchBundle !== 'function') return false
      const protoOriginal = proto.fetchBundle
      try {
        proto.fetchBundle = makePatched(protoOriginal)
      } catch (error) {
        state.bundles.lastError = message(error)
        return false
      }
      owners.push({ owner: proto, previous: { value: protoOriginal, writable: true, configurable: true } })
    }
    state.bundles.installed = true
    state.bundles.mode = 'fetchBundle'
    state.bundles.lastError = null
    const patchedRef = owners[0].owner.fetchBundle
    ctx.effect(() => () => {
      for (const item of owners) {
        if (item.owner.fetchBundle !== patchedRef) continue
        if (item.previous === undefined) delete item.owner.fetchBundle
        else Object.defineProperty(item.owner, 'fetchBundle', item.previous)
      }
    })
    log('info', '[self-heal] stale bundle revival attached to clientModules.fetchBundle')
    return true
  }

  const installBundleRevival = () => {
    if (!config.reviveStaleBundles) {
      state.bundles.lastError = 'disabled by config'
      return true
    }
    if (wrapPluginRoute()) return true
    if (wrapFetchBundle()) return true
    const registry = ctx.get('clientModules')
    if (!registry || typeof registry.bundleResource !== 'function') return false
    // The service instance is a Cordis proxy: own-property assignment silently
    // does not stick, so patch the class prototype that the proxy delegates to.
    let proto
    try {
      proto = Object.getPrototypeOf(registry)
    } catch {
      proto = undefined
    }
    if (!proto || typeof proto.bundleResource !== 'function') {
      state.bundles.lastError = 'clientModules prototype is not patchable'
      return false
    }
    const original = proto.bundleResource
    if (original[REVIVED]) {
      state.bundles.installed = true
      state.bundles.mode ??= 'prototype'
      return true
    }
    const patched = async function bundleResourceWithRevival(method, url) {
      noteBundleCall(url)
      const response = await original.call(this, method, url)
      if (!response || response.status !== 404) return response
      const revived = reviveBundle(this, method, url)
      if (revived === undefined) return response
      noteRevival(url)
      return revived
    }
    patched[REVIVED] = true
    try {
      proto.bundleResource = patched
    } catch (error) {
      state.bundles.lastError = message(error)
      return false
    }
    if (proto.bundleResource !== patched) {
      state.bundles.lastError = 'bundleResource assignment did not stick'
      return false
    }
    state.bundles.installed = true
    state.bundles.mode = 'prototype'
    state.bundles.lastError = null
    ctx.effect(() => () => {
      if (proto.bundleResource === patched) proto.bundleResource = original
    })
    log('info', '[self-heal] stale bundle revival attached to the clientModules prototype')
    return true
  }

  try {
    if (!installBundleRevival()) {
      // clientModules may activate after us; retry until the anchor exists.
      let stopping = false
      const tick = () => {
        if (stopping) return
        if (installBundleRevival()) {
          stopping = true
          writeStatus()
        }
      }
      const dispose = ctx.interval(tick, 1_000)
      ctx.effect(() => () => {
        stopping = true
        if (typeof dispose === 'function') dispose()
      })
    } else {
      // Reloading the client-modules plugin re-registers its route object, which
      // would drop our wrapper. Re-attach cheaply: wrapPluginRoute is idempotent.
      const keep = ctx.interval(() => {
        try {
          wrapPluginRoute()
        } catch {
          /* route table is mid-swap */
        }
      }, 5_000)
      ctx.effect(() => () => {
        if (typeof keep === 'function') keep()
      })
    }
  } catch (error) {
    state.bundles.lastError = message(error)
  }

  // ---------------------------------------------------------------------------
  // 2b) Exit cleaner
  //
  // Even with the response sweep above, the Host may be killed before it can
  // answer a request with the deletion headers, and a burst of launches can
  // outpace the sweep. Deleting the desktop cookie store once the shell has
  // exited is deterministic: the next launch starts with an empty auth jar and
  // mints a fresh cookie. The store is only reachable after Chromium releases
  // its lock, so the watcher waits for the shell process to disappear.
  // ---------------------------------------------------------------------------

  const installExitCleaner = () => {
    if (!config.clearCookieStoreOnExit) {
      state.exitCleaner = { started: false, pid: null, storeDir: null, reason: 'disabled by config' }
      return
    }
    const storeDir = resolveCookieStoreDir(config)
    if (!storeDir) {
      state.exitCleaner = { started: false, pid: null, storeDir: null, reason: 'APPDATA is not set' }
      return
    }
    let script
    try {
      script = join(dirname(fileURLToPath(import.meta.url)), 'tools', 'exit-clean.mjs')
      if (!statSync(script).isFile()) throw new Error('missing script')
    } catch {
      state.exitCleaner = { started: false, pid: null, storeDir, reason: `missing ${String(script)}` }
      log('warn', `[self-heal] exit cleaner unavailable: ${String(script)}`)
      return
    }
    const markerPath = join(statusDir, 'exit-cleaner.json')
    try {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      if (marker && isProcessAlive(Number(marker.pid))) {
        state.exitCleaner = { started: true, pid: Number(marker.pid), storeDir, reason: 'already running' }
        return
      }
    } catch {
      /* no previous watcher */
    }
    try {
      const child = spawn(
        process.execPath,
        [script, String(process.pid), String(process.ppid ?? 0), storeDir, statusDir],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        },
      )
      child.unref()
      state.exitCleaner = { started: true, pid: child.pid ?? null, storeDir, reason: 'armed' }
      try {
        writeFileSync(
          markerPath,
          `${JSON.stringify({ pid: child.pid ?? null, hostPid: process.pid, at: new Date().toISOString() })}\n`,
        )
      } catch {
        /* marker is an optimisation only */
      }
      log('info', `[self-heal] exit cleaner armed for ${storeDir} (pid ${String(child.pid)})`)
    } catch (error) {
      state.exitCleaner = { started: false, pid: null, storeDir, reason: message(error) }
      log('warn', `[self-heal] could not start exit cleaner: ${message(error)}`)
    }
  }

  try {
    installExitCleaner()
  } catch (error) {
    state.exitCleaner = { started: false, pid: null, storeDir: null, reason: message(error) }
  }

  // ---------------------------------------------------------------------------
  // 3) Optional tools for inspection / on-demand scans
  // ---------------------------------------------------------------------------

  const registerTools = () => {
    const tools = ctx.get('tools')
    if (!tools || typeof tools.register !== 'function') return
    const definitions = [
      {
        name: 'selfheal_status',
        description:
          'Report dsh-self-heal guard state: profile manifest BOM scans/repairs and stale auth-cookie sweeps.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_args, value) {
            return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
          },
        },
        async execute() {
          return snapshot()
        },
      },
      {
        name: 'selfheal_scan',
        description: 'Run the profile-manifest BOM scan immediately and return the per-file results.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_args, value) {
            return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
          },
        },
        async execute() {
          const results = scanManifests()
          restoreDragStrip()
          writeStatus()
          return { results, status: snapshot() }
        },
      },
    ]
    for (const definition of definitions) {
      try {
        ctx.effect(() => {
          const dispose = tools.register(definition)
          return () => {
            if (typeof dispose === 'function') dispose()
          }
        })
      } catch (error) {
        log('warn', `[self-heal] could not register ${definition.name}: ${message(error)}`)
      }
    }
  }

  try {
    registerTools()
  } catch (error) {
    log('warn', `[self-heal] tool registration failed: ${message(error)}`)
  }

  writeStatus()
  log(
    'info',
    `[self-heal] active (cookieGuard=${state.cookies.installed}, manifests=${manifestRoots(config).join('; ')})`,
  )
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    ...DEFAULTS,
    ...source,
    profileRoots: Array.isArray(source.profileRoots)
      ? source.profileRoots.filter((entry) => typeof entry === 'string' && entry.length > 0)
      : [],
  }
}

function manifestRoots(config) {
  const roots = new Set()
  for (const root of config.profileRoots) roots.add(root)
  const home = process.env.DSH_HOME
  if (home) roots.add(join(home, 'profiles'))
  const configured = process.env.DSH_PROFILE_DIR
  if (configured) roots.add(dirname(configured))
  const detected = detectProfileDir()
  if (detected) roots.add(dirname(detected))
  return [...roots]
}

/** The Host process runs with the profile directory as its working directory. */
function detectProfileDir() {
  const configured = process.env.DSH_PROFILE_DIR
  if (configured && isProfileDir(configured)) return configured
  const cwd = process.cwd()
  if (isProfileDir(cwd)) return cwd
  return undefined
}

function isProfileDir(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (!manifest || typeof manifest !== 'object') return false
    return Boolean(manifest.dsh?.profile) || String(manifest.name ?? '').startsWith('dsh-profile')
  } catch {
    return false
  }
}

function resolveStatusDir(profileDir) {
  const home = process.env.DSH_HOME
  if (home) return join(home, 'self-heal')
  if (profileDir) return join(profileDir, 'self-heal')
  return join(process.cwd(), 'self-heal')
}

/**
 * Rewrite a BOM-prefixed profile manifest without its BOM.
 * @param file absolute manifest path
 * @param config plugin config (`dryRun`)
 */
function repairManifest(file, config) {
  const raw = readFileSync(file)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  if (!hasBom) return { file, status: 'clean' }

  const body = raw.subarray(3)
  let parsed
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (error) {
    return { file, status: 'bom-but-invalid-json', error: message(error) }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { file, status: 'bom-but-unexpected-json' }
  }
  if (config.dryRun) return { file, status: 'would-strip-bom' }

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backup = `${file}.bom-${stamp}.bak`
  copyFileSync(file, backup)

  const temp = `${file}.selfheal-${process.pid}.tmp`
  writeFileSync(temp, body)
  renameSync(temp, file)

  const after = readFileSync(file)
  if (after.length >= 3 && after[0] === 0xef && after[1] === 0xbb && after[2] === 0xbf) {
    throw new Error('BOM still present after rewrite')
  }
  JSON.parse(after.toString('utf8'))

  return { file, status: 'repaired', backup, bytesRemoved: 3 }
}

function encodeBase64Url(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

/** Mirrors `cookieName()` in @deepseek-ai/dsh-client-connection. */
function cookieNameFor(authority) {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/** The cookie name the listener's own protocol expects to see. */
function expectedCookieName(ctx, host) {
  const secure = ctx.get('webServer')?.protocol === 'https:'
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`)
    return cookieNameFor(secure ? url.origin : url.host)
  } catch {
    return undefined
  }
}

function staleAuthCookies(request, expected) {
  const header = request?.headers?.cookie
  if (typeof header !== 'string' || !header.includes(COOKIE_PREFIX)) return []
  const stale = new Set()
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1) continue
    const cookieName = segment.slice(0, at).trim()
    if (!cookieName.startsWith(COOKIE_PREFIX)) continue
    if (cookieName === expected) continue
    stale.add(cookieName)
  }
  return [...stale]
}

function deletionHeader(name, secure) {
  const base = `${name}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict`
  return secure ? `${base}; Secure` : base
}

function countAuthCookies(header) {
  if (typeof header !== 'string') return 0
  let count = 0
  for (const segment of header.split(';')) {
    if (segment.trim().startsWith(COOKIE_PREFIX)) count += 1
  }
  return count
}

/** Names the core is minting in this response (`dsh-auth-*` Set-Cookie only). */
function coreAuthCookieNames(headers) {
  const names = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const at = value.indexOf('=')
    const cookieName = (at === -1 ? value : value.slice(0, at)).trim()
    if (cookieName.startsWith(COOKIE_PREFIX)) names.add(cookieName)
  }
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() !== 'set-cookie') continue
      add(headers[i + 1])
    }
    return names
  }
  if (headers && typeof headers === 'object') {
    for (const key of ['set-cookie', 'Set-Cookie']) {
      const value = headers[key]
      if (Array.isArray(value)) value.forEach(add)
      else add(value)
    }
  }
  return names
}

/** Request path without query (the launch token lives there). */
function requestPath(request) {
  return String(request?.url ?? '').split('?')[0].slice(0, 160)
}

/** Append one JSON line per request; keep the file bounded by rotating it. */
function recordRequest(file, entry) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    try {
      if (statSync(file).size > 512 * 1024) renameSync(file, `${file}.1`)
    } catch {
      /* first line */
    }
    appendFileSync(file, `${JSON.stringify(entry)}\n`)
  } catch {
    /* telemetry must never break serving */
  }
}

/** Electron userData `Network` directory that holds the cookie SQLite file. */
function resolveCookieStoreDir(config) {
  if (typeof config.cookieStoreDir === 'string' && config.cookieStoreDir.length > 0) {
    return config.cookieStoreDir
  }
  const appData = process.env.APPDATA
  if (typeof appData !== 'string' || appData.length === 0) return undefined
  return join(appData, '@deepseek-ai', 'dsh-desktop', 'Network')
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
