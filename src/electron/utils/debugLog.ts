// ----- FreeShow -----
// DEBUG BUILD ONLY: extensive startup/hang logging (issue #2595)
// Everything is written to <app data>/debug-logs/freeshow-debug-<date>.log by a worker thread
// (./debugLogWorker.ts), which also detects and samples a blocked main thread.
// Set the environment variable FS_DEBUG_LOG=0 to turn all of this off.
//
// This file must not import anything from the app, it is loaded before everything else.

import dns from "dns"
import type { BrowserWindow, WebContents } from "electron"
import { app, ipcMain, powerMonitor, screen } from "electron"
import fs from "fs"
import os from "os"
import path from "path"
import { monitorEventLoopDelay, performance } from "perf_hooks"
import util from "util"
import { Worker } from "worker_threads"

export const DEBUG_LOG_ENABLED = process.env.FS_DEBUG_LOG !== "0"

const startedAt = Date.now()
const HEARTBEAT_INTERVAL = 250
const SUMMARY_INTERVAL = 5000
const KEEP_LOG_FILES = 14
const MAX_INDIVIDUAL_IPC_LINES = 4000 // every incoming message is logged until this many, then only summaries
const SLOW_IPC_SYNC_MS = 100
const SLOW_HANDLER_MS = 300
const SLOW_FS_SYNC_MS = 50
const SLOW_PROBE_MS = 200
const SLOW_PING_MS = 250

// unpatched references, the logger must not measure (or recurse into) itself
const rawFs = { openSync: fs.openSync, writeSync: fs.writeSync, mkdirSync: fs.mkdirSync, readdirSync: fs.readdirSync, unlinkSync: fs.unlinkSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync, stat: fs.stat }

let installed = false
let worker: Worker | null = null
let fallbackFd: number | null = null
let logFilePath = ""
const earlyLines: string[] = []

// ----- WRITING -----

function stamp(now = Date.now()) {
    const d = new Date(now)
    const pad = (n: number, l = 2) => String(n).padStart(l, "0")
    const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    return `${clock} +${((now - startedAt) / 1000).toFixed(3)}s`
}

function truncate(value: string, max = 2000) {
    return value.length > max ? `${value.slice(0, max)}... (+${value.length - max} chars)` : value
}

function ms(value: number) {
    return value >= 100 ? `${Math.round(value)}ms` : `${value.toFixed(1)}ms`
}

export function dlog(tag: string, message: string) {
    if (!DEBUG_LOG_ENABLED) return

    const line = `${stamp()} [${tag}] ${message}`
    if (worker) {
        try {
            worker.postMessage({ t: "log", line })
            return
        } catch (err) {
            worker = null
        }
    }

    if (fallbackFd !== null) {
        try {
            rawFs.writeSync(fallbackFd, line + "\n")
        } catch (err) {
            // nothing useful to do if the log file can't be written
        }
        return
    }

    if (!installed && earlyLines.length < 2000) earlyLines.push(line)
}

export function getDebugLogPath() {
    return logFilePath
}

// ----- INSTALL -----

// called once, as the very first thing in the main process
function install() {
    if (!DEBUG_LOG_ENABLED || installed) return
    // only the main process has "app" (this module is never meant to run in a worker or utility process)
    if (!app || typeof app.getPath !== "function") return

    let folder = ""
    try {
        folder = path.join(app.getPath("userData"), "debug-logs")
        rawFs.mkdirSync(folder, { recursive: true })
        pruneOldLogs(folder)

        const d = new Date()
        const pad = (n: number) => String(n).padStart(2, "0")
        const name = `freeshow-debug-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.log`
        logFilePath = path.join(folder, name)
    } catch (err) {
        return
    }

    try {
        worker = new Worker(path.join(__dirname, "debugLogWorker.js"), { workerData: { filePath: logFilePath, startedAt } })
        worker.on("error", (err) => {
            worker = null
            openFallback()
            dlog("LOGGER", `worker failed, writing from the main thread instead (no block detection): ${String(err?.message || err)}`)
        })
        worker.on("exit", () => (worker = null))
        worker.unref()
    } catch (err) {
        worker = null
        openFallback()
    }

    installed = true
    earlyLines.splice(0).forEach((line) => (worker ? worker.postMessage({ t: "log", line }) : fallbackFd !== null ? rawFs.writeSync(fallbackFd, line + "\n") : null))

    logHeader(folder)
    startHeartbeat()
    patchConsole()
    patchFsSync()
    patchIpcMain()
    hookProcess()
    hookApp()
    startSummaries()
}

function openFallback() {
    if (fallbackFd !== null || !logFilePath) return
    try {
        fallbackFd = rawFs.openSync(logFilePath, "a")
    } catch (err) {
        fallbackFd = null
    }
}

function pruneOldLogs(folder: string) {
    const files = rawFs
        .readdirSync(folder)
        .filter((name) => name.startsWith("freeshow-debug-") && name.endsWith(".log"))
        .sort()
    files.slice(0, Math.max(0, files.length - (KEEP_LOG_FILES - 1))).forEach((name) => {
        try {
            rawFs.unlinkSync(path.join(folder, name))
        } catch (err) {
            // keep it then
        }
    })
}

function logHeader(folder: string) {
    dlog("START", `FreeShow ${app.getVersion()} DEBUG LOGGING BUILD | electron ${process.versions.electron} chrome ${process.versions.chrome} node ${process.versions.node}`)
    dlog("START", `platform=${process.platform} ${os.release()} arch=${process.arch} pid=${process.pid} argv=${JSON.stringify(process.argv.slice(1))}`)
    dlog("START", `cpu="${os.cpus()[0]?.model || "?"}" x${os.cpus().length} | memory total=${mb(os.totalmem())} free=${mb(os.freemem())} | system uptime=${duration(os.uptime() * 1000)}`)
    dlog("START", `log file: ${logFilePath}`)

    const interfaces = Object.entries(os.networkInterfaces())
        .map(
            ([name, list]) =>
                `${name}=[${(list || [])
                    .filter((a) => !a.internal)
                    .map((a) => a.address)
                    .join(", ")}]`
        )
        .filter((a) => !a.endsWith("=[]"))
    dlog("START", `network interfaces: ${interfaces.join(" ") || "none"}`)

    // how long has the app been closed, and did the previous session end normally?
    const lastRunPath = path.join(folder, "last-run.json")
    try {
        const last = JSON.parse(rawFs.readFileSync(lastRunPath, "utf8"))
        const lastSeen = last.exitedAt || last.lastAliveAt || last.startedAt
        dlog("START", `previous session: started ${new Date(last.startedAt).toLocaleString()}, ${last.exitedAt ? "closed normally" : "DID NOT close normally (killed or crashed)"}, last seen ${duration(startedAt - lastSeen)} ago, it ran for ${duration(lastSeen - last.startedAt)}`)
    } catch (err) {
        dlog("START", "previous session: no record (first run of the debug build)")
    }

    const lastRun: { startedAt: number; lastAliveAt: number; exitedAt?: number } = { startedAt, lastAliveAt: startedAt }
    const saveLastRun = () => {
        try {
            rawFs.writeFileSync(lastRunPath, JSON.stringify(lastRun))
        } catch (err) {
            // not important
        }
    }
    saveLastRun()
    setInterval(() => {
        lastRun.lastAliveAt = Date.now()
        saveLastRun()
    }, 30000).unref()
    app.on("will-quit", () => {
        lastRun.exitedAt = Date.now()
        saveLastRun()
    })
}

function mb(bytes: number) {
    return `${Math.round(bytes / 1024 / 1024)}MB`
}

function duration(millis: number) {
    const s = Math.max(0, Math.round(millis / 1000))
    if (s < 120) return `${s}s`
    if (s < 7200) return `${Math.round(s / 60)}min`
    return `${(s / 3600).toFixed(1)}h`
}

// ----- MAIN EVENT LOOP -----

function startHeartbeat() {
    let last = Date.now()
    setInterval(() => {
        const now = Date.now()
        const late = now - last - HEARTBEAT_INTERVAL
        last = now

        // the worker reports a block while it is happening, this reports it (with the exact length) once it is over
        if (late >= 200) dlog("MAIN LAG", `main event loop was busy/blocked for about ${late}ms`)

        try {
            worker?.postMessage({ t: "hb" })
        } catch (err) {
            worker = null
        }
    }, HEARTBEAT_INTERVAL).unref()
}

// ----- CONSOLE -----

function patchConsole() {
    const levels = ["log", "info", "warn", "error", "debug"] as const
    levels.forEach((level) => {
        // eslint-disable-next-line no-console
        const original = console[level].bind(console)
        // eslint-disable-next-line no-console
        console[level] = (...args: any[]) => {
            try {
                dlog(`console.${level}`, truncate(util.format(...args), 4000))
            } catch (err) {
                // never let logging break the app
            }
            original(...args)
        }
    })
}

// ----- SYNCHRONOUS FILE ACCESS (blocks the main thread) -----

type Stat = { n: number; total: number; max: number; maxInfo: string }
function addStat(map: Map<string, Stat>, key: string, time: number, info = "") {
    let stat = map.get(key)
    if (!stat) map.set(key, (stat = { n: 0, total: 0, max: 0, maxInfo: "" }))
    stat.n++
    stat.total += time
    if (time > stat.max) {
        stat.max = time
        stat.maxInfo = info
    }
}

function formatStats(map: Map<string, Stat>, limit = 12) {
    const entries = [...map.entries()].sort((a, b) => b[1].total - a[1].total)
    const total = entries.reduce((sum, [, s]) => sum + s.n, 0)
    const time = entries.reduce((sum, [, s]) => sum + s.total, 0)
    const top = entries.slice(0, limit).map(([key, s]) => `${key} n=${s.n} t=${ms(s.total)} max=${ms(s.max)}`)
    const more = entries.length > limit ? ` | +${entries.length - limit} more` : ""
    return `total n=${total} t=${ms(time)} | ${top.join(" | ")}${more}`
}

const fsSyncStats = new Map<string, Stat>()
function patchFsSync() {
    const names = ["existsSync", "readFileSync", "writeFileSync", "appendFileSync", "statSync", "lstatSync", "readdirSync", "mkdirSync", "accessSync", "unlinkSync", "renameSync", "rmSync", "copyFileSync", "openSync", "realpathSync"]
    const target = fs as any

    names.forEach((name) => {
        const original = target[name]
        if (typeof original !== "function") return

        const wrapped = function (this: any, ...args: any[]) {
            const t = performance.now()
            try {
                return original.apply(this, args)
            } finally {
                const time = performance.now() - t
                const info = typeof args[0] === "string" ? args[0] : Buffer.isBuffer(args[0]) ? "(buffer path)" : `fd ${String(args[0])}`
                addStat(fsSyncStats, name, time, info)
                if (time >= SLOW_FS_SYNC_MS) dlog("FS-SYNC SLOW", `${name} took ${ms(time)}: ${truncate(info, 400)}`)
            }
        }
        // keep static members like realpathSync.native
        Object.assign(wrapped, original)

        try {
            target[name] = wrapped
        } catch (err) {
            dlog("LOGGER", `could not instrument fs.${name}`)
        }
    })
}

// ----- IPC: RENDERER -> MAIN -----

const ipcInStats = new Map<string, Stat>()
let individualIpcLines = 0

function subChannel(msg: any) {
    const sub = msg?.channel
    if (typeof sub === "string") return `:${sub}`
    if (Array.isArray(sub)) return `:${sub.join("+")}`
    return ""
}

function patchIpcMain() {
    const target = ipcMain as any
    const originalOn = ipcMain.on.bind(ipcMain)
    const originalOnce = ipcMain.once.bind(ipcMain)

    const wrap = (channel: string, listener: (...args: any[]) => any) => {
        const wrapped = function (this: any, event: any, ...args: any[]) {
            const t = performance.now()
            try {
                return listener.apply(this, [event, ...args])
            } finally {
                const time = performance.now() - t
                const key = `${channel}${subChannel(args[0])}`
                addStat(ipcInStats, key, time)

                const slow = time >= SLOW_IPC_SYNC_MS
                if (slow || individualIpcLines < MAX_INDIVIDUAL_IPC_LINES) {
                    individualIpcLines++
                    dlog(slow ? "IPC-IN SLOW" : "IPC-IN", `${key} from wc#${String(event?.sender?.id ?? "?")} sync=${ms(time)}${slow ? " (main thread was blocked for this long)" : ""}`)
                    if (individualIpcLines === MAX_INDIVIDUAL_IPC_LINES) dlog("IPC-IN", "individual message lines stop here, see the [IPC-IN 5s] summaries and SLOW lines from now on")
                }
            }
        }
        // lets removeListener(original) still find it
        ;(wrapped as any).listener = listener
        return wrapped
    }

    target.on = target.addListener = (channel: string, listener: (...args: any[]) => any) => originalOn(channel, wrap(channel, listener))
    target.once = (channel: string, listener: (...args: any[]) => any) => originalOnce(channel, wrap(channel, listener))

    // messages from the renderer side instrumentation (preload.ts), not measured themselves
    originalOn("DEBUG_LOG", (event: Electron.IpcMainEvent, line: string) => dlog(`RENDERER wc#${event.sender.id}`, truncate(String(line), 4000)))
    originalOn("DEBUG_PONG", (_event: Electron.IpcMainEvent, seq: number) => onPong(seq))
}

// ----- IPC: MAIN HANDLERS (full time including awaits) -----

const handlerStats = new Map<string, Stat>()
const inFlight = new Map<number, { id: string; t: number }>()
let handlerSeq = 0

// approximate, bounded so it can never be the slow part itself
function estimateSize(value: any, budget = { nodes: 3000 }, depth = 0): number {
    if (value === null || value === undefined) return 0
    if (typeof value === "string") return value.length
    if (typeof value !== "object") return 8
    if (ArrayBuffer.isView(value)) return value.byteLength
    if (value instanceof ArrayBuffer) return value.byteLength
    if (depth > 6) return 0

    let size = 0
    for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue
        if (budget.nodes-- <= 0) break
        size += key.length + estimateSize(value[key], budget, depth + 1)
    }
    return size
}

// used by IPC/main.ts: call when a MAIN handler starts, call the returned function when it has replied
export function debugHandlerStart(id: string): (response?: any) => void {
    if (!DEBUG_LOG_ENABLED || !installed) return noop

    const seq = ++handlerSeq
    const t = performance.now()
    inFlight.set(seq, { id, t })

    return (response?: any) => {
        inFlight.delete(seq)
        const time = performance.now() - t
        addStat(handlerStats, id, time)

        let size = 0
        if (response !== undefined) {
            const budget = { nodes: 3000 }
            size = estimateSize(response, budget)
            if (size > 512 * 1024) dlog("IPC-REPLY LARGE", `${id} reply is ${budget.nodes <= 0 ? "more than " : "about "}${mb(size)} (large replies queue up behind each other on the way to the window)`)
        }
        if (time >= SLOW_HANDLER_MS) dlog("IPC-HANDLER SLOW", `${id} took ${ms(time)} from request to reply`)
    }
}
function noop() {
    // debug logging disabled
}

// ----- IPC: MAIN -> RENDERER -----

const ipcOutStats = new Map<string, Stat>()
const ipcOutBytes = new Map<string, number>()

function hookWebContents(contents: WebContents) {
    const id = contents.id
    let type = "?"
    try {
        type = contents.getType()
    } catch (err) {
        // ignore
    }
    dlog("WEBCONTENTS", `created wc#${id} type=${type}`)

    const originalSend = contents.send.bind(contents)
    ;(contents as any).send = (channel: string, ...args: any[]) => {
        if (channel !== "DEBUG_PING") {
            const key = `wc#${id} ${channel}${subChannel(args[0])}`
            addStat(ipcOutStats, key, 0)
            const size = estimateSize(args, { nodes: 400 })
            ipcOutBytes.set(key, (ipcOutBytes.get(key) || 0) + size)
        }
        return originalSend(channel, ...args)
    }

    contents.on("did-start-loading", () => dlog("WEBCONTENTS", `wc#${id} did-start-loading`))
    contents.on("did-finish-load", () => dlog("WEBCONTENTS", `wc#${id} did-finish-load ${truncate(contents.getURL(), 200)}`))
    contents.on("did-fail-load", (_e, code, description, url) => dlog("WEBCONTENTS", `wc#${id} did-fail-load ${code} ${description} ${truncate(String(url), 200)}`))
    contents.on("render-process-gone", (_e, details) => dlog("WEBCONTENTS", `wc#${id} RENDER PROCESS GONE reason=${details.reason} exitCode=${details.exitCode}`))
    contents.on("unresponsive", () => dlog("WEBCONTENTS", `wc#${id} UNRESPONSIVE (Chromium reports the window is hung)`))
    contents.on("responsive", () => dlog("WEBCONTENTS", `wc#${id} responsive again`))
    contents.on("destroyed", () => dlog("WEBCONTENTS", `wc#${id} destroyed`))
}

// ----- IPC ROUND TRIP (main -> main window -> main) -----

let pingWindow: BrowserWindow | null = null
let pingSeq = 0
let gotFirstPong = false
let lastNotAnsweringLog = 0
const pendingPings = new Map<number, number>()

export function debugSetMainWindow(window: BrowserWindow) {
    if (!DEBUG_LOG_ENABLED || !installed) return
    pingWindow = window
    gotFirstPong = false
    pendingPings.clear()
    dlog("WINDOW", `main window is wc#${window.webContents.id}`)
}

function startPing() {
    setInterval(() => {
        if (!pingWindow || pingWindow.isDestroyed() || pingWindow.webContents.isDestroyed()) return
        const now = Date.now()

        // forget very old ones (window reloaded etc.)
        pendingPings.forEach((sentAt, oldSeq) => {
            if (now - sentAt > 120000) pendingPings.delete(oldSeq)
        })

        if (gotFirstPong && pendingPings.size) {
            const oldest = Math.min(...pendingPings.values())
            const age = now - oldest
            if (age >= 2000 && now - lastNotAnsweringLog >= 2000) {
                lastNotAnsweringLog = now
                dlog("RENDERER NOT ANSWERING", `main window has not answered an IPC ping for ${age}ms (${pendingPings.size} unanswered). Its JS thread is busy, or messages are queued up`)
                sampleRendererStack(pingWindow.webContents)
            }
        }

        const seq = ++pingSeq
        pendingPings.set(seq, now)
        try {
            pingWindow.webContents.send("DEBUG_PING", seq)
        } catch (err) {
            pendingPings.delete(seq)
        }
    }, 1000).unref()
}

function onPong(seq: number) {
    const sentAt = pendingPings.get(seq)
    if (!sentAt) return
    pendingPings.delete(seq)

    const roundTrip = Date.now() - sentAt
    if (!gotFirstPong) {
        gotFirstPong = true
        dlog("IPC-PING", `first answer from the main window (${roundTrip}ms), round trips over ${SLOW_PING_MS}ms are logged from now on`)
        // pings sent before the window could answer are not meaningful
        pendingPings.clear()
        return
    }
    if (roundTrip >= SLOW_PING_MS) dlog("IPC-PING SLOW", `main -> main window -> main took ${roundTrip}ms`)
}

// read what the main window's JS thread is doing right now, through the Chrome DevTools protocol
let rendererSamples = 0
let rendererSampling = false
function sampleRendererStack(contents: WebContents) {
    if (rendererSampling || rendererSamples >= 40) return
    rendererSampling = true
    rendererSamples++
    const sample = rendererSamples

    const dbg = contents.debugger
    const scriptUrls = new Map<string, string>()
    let done = false

    const cleanup = () => {
        if (done) return
        done = true
        rendererSampling = false
        dbg.removeListener("message", onMessage)
        try {
            if (dbg.isAttached()) dbg.detach()
        } catch (err) {
            // already detached
        }
    }

    function onMessage(_event: Electron.Event, method: string, params: any) {
        if (method === "Debugger.scriptParsed") {
            if (params?.url) scriptUrls.set(String(params.scriptId), params.url)
            return
        }
        if (method !== "Debugger.paused") return

        const frames: any[] = params?.callFrames || []
        const lines = frames.slice(0, 40).map((frame) => {
            const location = frame.location || {}
            const file = frame.url || scriptUrls.get(String(location.scriptId)) || `script ${String(location.scriptId)}`
            return `        at ${frame.functionName || "(anonymous)"} (${file}:${Number(location.lineNumber) + 1}:${Number(location.columnNumber) + 1})`
        })

        // resume first, the window is frozen while paused
        dbg.sendCommand("Debugger.resume")
            .catch(() => null)
            .finally(cleanup)
        dlog("RENDERER STACK", `sample ${sample}\n${lines.join("\n") || "        (no JS frames, the window is idle: messages are queued rather than its thread being busy)"}`)
    }

    try {
        if (dbg.isAttached()) {
            rendererSampling = false
            return
        }
        dbg.attach("1.3")
        dbg.on("message", onMessage)
        dbg.sendCommand("Debugger.enable").catch(() => null)
        dbg.sendCommand("Debugger.pause").catch(() => null)

        setTimeout(() => {
            if (done) return
            dlog("RENDERER STACK", `sample ${sample}: no answer after 8s`)
            dbg.sendCommand("Debugger.resume").catch(() => null)
            cleanup()
        }, 8000)
    } catch (err) {
        dlog("RENDERER STACK", `could not sample the main window: ${String((err as Error)?.message || err)}`)
        rendererSamples = 40 // not supported here, don't retry
        cleanup()
    }
}

// ----- PROCESS & APP EVENTS -----

function hookProcess() {
    // "monitor" does not change how the error is handled
    process.on("uncaughtExceptionMonitor", (err, origin) => dlog("UNCAUGHT", `${origin}: ${truncate(String(err?.stack || err), 6000)}`))
    process.on("warning", (warning) => dlog("NODE WARNING", truncate(String(warning?.stack || warning), 3000)))
    process.on("exit", (code) => dlog("EXIT", `main process exit code=${code}`))
}

function hookApp() {
    app.on("web-contents-created", (_e, contents) => hookWebContents(contents))
    app.on("browser-window-created", (_e, window) => {
        const id = window.webContents.id
        dlog("WINDOW", `created window for wc#${id} bounds=${JSON.stringify(window.getBounds())}`)
        window.once("ready-to-show", () => dlog("WINDOW", `wc#${id} ready-to-show title="${window.getTitle()}"`))
        window.on("show", () => dlog("WINDOW", `wc#${id} show`))
        window.on("hide", () => dlog("WINDOW", `wc#${id} hide`))
        window.on("closed", () => dlog("WINDOW", `wc#${id} closed`))
    })
    app.on("child-process-gone", (_e, details) => dlog("PROCESS", `CHILD PROCESS GONE type=${details.type} name=${details.name || ""} reason=${details.reason} exitCode=${details.exitCode}`))
    app.on("before-quit", () => dlog("APP", "before-quit"))
    app.on("will-quit", () => dlog("APP", "will-quit"))
    app.on("window-all-closed", () => dlog("APP", "window-all-closed"))

    app.whenReady()
        .then(() => {
            dlog("APP", "ready")
            afterReady()
        })
        .catch(() => null)
}

function afterReady() {
    try {
        dlog("SYSTEM", `system idle time (no mouse/keyboard) before launch: ${powerMonitor.getSystemIdleTime()}s`)
        const events = ["suspend", "resume", "lock-screen", "unlock-screen", "on-ac", "on-battery", "shutdown"]
        events.forEach((name) => powerMonitor.on(name as any, () => dlog("POWER", name)))
    } catch (err) {
        dlog("SYSTEM", `power monitor not available: ${String(err)}`)
    }

    try {
        const describe = (d: Electron.Display) => `#${d.id}${d.internal ? " internal" : ""} ${d.bounds.width}x${d.bounds.height}@${d.bounds.x},${d.bounds.y} scale=${d.scaleFactor} ${d.displayFrequency}Hz`
        dlog("DISPLAY", `at launch: ${screen.getAllDisplays().map(describe).join(" | ")}`)
        screen.on("display-added", (_e, d) => dlog("DISPLAY", `ADDED ${describe(d)}`))
        screen.on("display-removed", (_e, d) => dlog("DISPLAY", `REMOVED ${describe(d)}`))
        screen.on("display-metrics-changed", (_e, d, changed) => dlog("DISPLAY", `CHANGED ${describe(d)} (${changed.join(", ")})`))
    } catch (err) {
        dlog("DISPLAY", `screen not available: ${String(err)}`)
    }

    startPing()
    startProbes()
    startProcessMetrics()
}

// ----- DISK / THREAD POOL / NETWORK PROBES -----

function startProbes() {
    const targets: { name: string; path: string; pendingSince: number; lastPendingLog: number }[] = [{ name: "app data", path: app.getPath("userData"), pendingSince: 0, lastPendingLog: 0 }]

    // the Shows folder, resolved late because the stores are not loaded yet at install time
    setTimeout(() => {
        try {
            const { config } = require("../data/store")
            const root = config.get("dataPath")
            if (root) targets.push({ name: "shows folder", path: path.join(root, "Shows"), pendingSince: 0, lastPendingLog: 0 })
            dlog("PROBE", `data folder: ${String(root)}`)
        } catch (err) {
            dlog("PROBE", `could not resolve the data folder: ${String(err)}`)
        }
    }, 3000)

    // an async stat goes through the same thread pool as every other async file read in the app:
    // if this is slow, either the disk is slow to answer or the pool is full of stuck work
    setInterval(() => {
        const now = Date.now()
        targets.forEach((target) => {
            if (target.pendingSince) {
                if (now - target.pendingSince >= 2000 && now - target.lastPendingLog >= 2000) {
                    target.lastPendingLog = now
                    dlog("PROBE STUCK", `async file check of ${target.name} has been waiting for ${now - target.pendingSince}ms (slow disk, or the file thread pool is full)`)
                }
                return
            }

            target.pendingSince = now
            const t = performance.now()
            rawFs.stat(target.path, (err) => {
                const time = performance.now() - t
                target.pendingSince = 0
                if (time >= SLOW_PROBE_MS) dlog("PROBE SLOW", `async file check of ${target.name} took ${ms(time)}${err ? ` (${err.code})` : ""}`)
            })
        })
    }, 1000).unref()

    let dnsPending = false
    let dnsLogged = 0
    const dnsProbe = () => {
        if (dnsPending) return
        dnsPending = true
        const t = performance.now()
        dns.lookup("github.com", (err) => {
            const time = performance.now() - t
            dnsPending = false
            // the first few always, after that only when slow or failing
            if (dnsLogged < 3 || time >= 1000 || err) {
                dnsLogged++
                dlog(time >= 1000 || err ? "PROBE SLOW" : "PROBE", `DNS lookup took ${ms(time)}${err ? ` and failed (${err.code})` : ""}`)
            }
        })
    }
    dnsProbe()
    setInterval(dnsProbe, 15000).unref()
}

function startProcessMetrics() {
    const report = () => {
        try {
            const metrics = app.getAppMetrics().map((m) => `${m.type}${m.name ? `(${m.name})` : ""}#${m.pid} cpu=${Math.round(m.cpu.percentCPUUsage)}% mem=${Math.round((m.memory?.workingSetSize || 0) / 1024)}MB`)
            dlog("PROCESSES", `${metrics.join(" | ")} | system free memory=${mb(os.freemem())}`)
        } catch (err) {
            // ignore
        }
    }

    report()
    // every 5 seconds for the first 10 minutes, every 30 seconds after that
    let ticks = 0
    setInterval(() => {
        ticks++
        if (ticks <= 120 || ticks % 6 === 0) report()
    }, 5000).unref()
}

// ----- PERIODIC SUMMARIES -----

function startSummaries() {
    const loopDelay = monitorEventLoopDelay({ resolution: 20 })
    loopDelay.enable()

    setInterval(() => {
        const maxDelay = loopDelay.max / 1e6
        if (maxDelay >= 50) dlog("MAIN LOOP 5s", `event loop delay max=${ms(maxDelay)} mean=${ms(loopDelay.mean / 1e6)} p99=${ms(loopDelay.percentile(99) / 1e6)}`)
        loopDelay.reset()

        if (ipcInStats.size) dlog("IPC-IN 5s", formatStats(ipcInStats))
        ipcInStats.clear()

        if (handlerStats.size) dlog("IPC-HANDLERS 5s", formatStats(handlerStats))
        handlerStats.clear()

        if (ipcOutStats.size) {
            const entries = [...ipcOutStats.entries()].sort((a, b) => (ipcOutBytes.get(b[0]) || 0) - (ipcOutBytes.get(a[0]) || 0) || b[1].n - a[1].n)
            const total = entries.reduce((sum, [, s]) => sum + s.n, 0)
            const bytes = [...ipcOutBytes.values()].reduce((sum, b) => sum + b, 0)
            const top = entries.slice(0, 12).map(([key, s]) => `${key} n=${s.n} ~${Math.round((ipcOutBytes.get(key) || 0) / 1024)}KB`)
            dlog("IPC-OUT 5s", `total n=${total} ~${Math.round(bytes / 1024)}KB | ${top.join(" | ")}${entries.length > 12 ? ` | +${entries.length - 12} more` : ""}`)
        }
        ipcOutStats.clear()
        ipcOutBytes.clear()

        if (fsSyncStats.size) {
            const time = [...fsSyncStats.values()].reduce((sum, s) => sum + s.total, 0)
            // only worth a line when it adds up
            if (time >= 20) {
                const slowest = [...fsSyncStats.entries()].sort((a, b) => b[1].max - a[1].max)[0]
                dlog("FS-SYNC 5s", `${formatStats(fsSyncStats, 8)} | slowest: ${slowest[0]} ${ms(slowest[1].max)} ${truncate(slowest[1].maxInfo, 300)}`)
            }
        }
        fsSyncStats.clear()

        if (inFlight.size) {
            const now = performance.now()
            const waiting = [...inFlight.values()].filter((a) => now - a.t >= 1000)
            if (waiting.length) {
                const byId = new Map<string, { n: number; oldest: number }>()
                waiting.forEach((a) => {
                    const entry = byId.get(a.id) || { n: 0, oldest: 0 }
                    entry.n++
                    entry.oldest = Math.max(entry.oldest, now - a.t)
                    byId.set(a.id, entry)
                })
                dlog("IPC-HANDLERS WAITING", `${waiting.length} request(s) from the window still not answered: ${[...byId.entries()].map(([id, e]) => `${id} x${e.n} (oldest ${ms(e.oldest)})`).join(" | ")}`)
            }
        }
    }, SUMMARY_INTERVAL).unref()
}

// milestones from the rest of the app
export function debugMark(message: string) {
    dlog("MARK", message)
}

install()
