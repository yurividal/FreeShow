// ----- FreeShow -----
// DEBUG BUILD ONLY: log writer + main thread watchdog (see ./debugLog.ts)
// Runs in a worker thread so that lines still reach the disk, and a blocked main
// event loop is still detected and sampled, while the main thread is stuck.

import fs from "fs"
import inspector from "inspector"
import { parentPort, workerData } from "worker_threads"

type WorkerMessage = { t: "log"; line: string } | { t: "hb" } | { t: "config"; blockMs?: number }

const startedAt: number = workerData?.startedAt || Date.now()
const MAX_BYTES = 200 * 1024 * 1024 // stop detailed logging after this, block reports are always kept
const CHECK_INTERVAL = 250
const SAMPLE_INTERVAL = 2000
const MAX_STACK_SAMPLES = 300

let blockMs = 1000
let fd: number | null = null
let writtenBytes = 0
let capped = false

try {
    fd = fs.openSync(workerData.filePath, "a")
} catch (err) {
    fd = null
}

function stamp(now = Date.now()) {
    const d = new Date(now)
    const pad = (n: number, l = 2) => String(n).padStart(l, "0")
    const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    return `${clock} +${((now - startedAt) / 1000).toFixed(3)}s`
}

function write(line: string, force = false) {
    if (fd === null) return
    if (capped && !force) return

    try {
        const data = line.endsWith("\n") ? line : line + "\n"
        writtenBytes += fs.writeSync(fd, data)

        if (!capped && writtenBytes > MAX_BYTES) {
            capped = true
            fs.writeSync(fd, `${stamp()} [LOGGER] size limit reached, only main thread block reports are written from now on\n`)
        }
    } catch (err) {
        // nothing useful to do if the log file can't be written
    }
}

// ----- MAIN THREAD WATCHDOG -----

let lastHeartbeat = Date.now()
let lastCheck = Date.now()
let blockedSince = 0
let lastSampleAt = 0
let stackSamples = 0
let sampling = false

setInterval(() => {
    const now = Date.now()

    // this timer itself was late: the whole process (or machine) was stalled/suspended, not just the main thread
    const ownGap = now - lastCheck
    lastCheck = now
    if (ownGap > 2000) {
        write(`${stamp(now)} [WATCHDOG] whole process stalled for ${ownGap}ms (system sleep, or the machine was starved)`, true)
        lastHeartbeat = now
        return
    }

    const silentFor = now - lastHeartbeat
    if (silentFor < blockMs) return

    if (!blockedSince) {
        blockedSince = lastHeartbeat
        lastSampleAt = now
        write(`${stamp(now)} [MAIN BLOCKED] main thread event loop has not run for ${silentFor}ms`, true)
        sampleMainThreadStack()
        return
    }

    if (now - lastSampleAt >= SAMPLE_INTERVAL) {
        lastSampleAt = now
        write(`${stamp(now)} [MAIN BLOCKED] still blocked, ${now - blockedSince}ms so far`, true)
        sampleMainThreadStack()
    }
}, CHECK_INTERVAL)

function onHeartbeat() {
    const now = Date.now()
    if (blockedSince) {
        write(`${stamp(now)} [MAIN BLOCKED] recovered, was blocked for ${now - blockedSince}ms`, true)
        blockedSince = 0
        lastSampleAt = 0
    }
    lastHeartbeat = now
}

// pause the main thread through the inspector just long enough to read its JS call stack.
// If it is stuck inside a native/synchronous system call the pause only lands when that call
// returns, so the stack then shows the JS function that made the call.
function sampleMainThreadStack() {
    if (sampling || stackSamples >= MAX_STACK_SAMPLES) return
    sampling = true
    stackSamples++

    const requestedAt = Date.now()
    let session: inspector.Session | null = null
    let finished = false

    const finish = () => {
        if (finished) return
        finished = true
        sampling = false
        try {
            session?.post("Debugger.resume")
            session?.post("Debugger.disable")
            session?.disconnect()
        } catch (err) {
            // session already gone
        }
    }

    try {
        session = new inspector.Session()
        ;(session as any).connectToMainThread()

        // enabling the debugger announces every loaded script, which gives the file name for each frame
        const scriptUrls = new Map<string, string>()
        session.on("Debugger.scriptParsed", (message: any) => {
            if (message?.params?.url) scriptUrls.set(String(message.params.scriptId), message.params.url)
        })

        session.on("Debugger.paused", (message: any) => {
            const frames: any[] = message?.params?.callFrames || []
            const lines = frames.slice(0, 40).map((frame) => {
                const location = frame.location || {}
                const file = frame.url || scriptUrls.get(String(location.scriptId)) || `script ${String(location.scriptId)}`
                return `        at ${frame.functionName || "(anonymous)"} (${file}:${Number(location.lineNumber) + 1}:${Number(location.columnNumber) + 1})`
            })

            // resume first, the main thread is frozen for as long as this handler runs
            try {
                session?.post("Debugger.resume")
            } catch (err) {
                // ignore
            }

            const waited = Date.now() - requestedAt
            write(`${stamp()} [MAIN STACK] sample ${stackSamples} (pause landed after ${waited}ms)\n${lines.join("\n") || "        (no JS frames, main thread is idle or in native code)"}`, true)
            finish()
        })

        session.post("Debugger.enable")
        session.post("Debugger.pause")

        // never leave the session open: if the main thread never reaches JS again this just ends quietly
        setTimeout(() => {
            if (finished) return
            write(`${stamp()} [MAIN STACK] sample ${stackSamples}: no answer after 60s (blocked in native code the whole time)`, true)
            finish()
        }, 60000)
    } catch (err) {
        write(`${stamp()} [MAIN STACK] could not sample main thread: ${String((err as Error)?.message || err)}`, true)
        stackSamples = MAX_STACK_SAMPLES // not supported here, don't retry
        finish()
    }
}

// ----- MESSAGES -----

parentPort?.on("message", (msg: WorkerMessage) => {
    if (msg.t === "hb") onHeartbeat()
    else if (msg.t === "log") write(msg.line)
    else if (msg.t === "config" && msg.blockMs) blockMs = msg.blockMs
})

write(`${stamp()} [LOGGER] log writer and main thread watchdog started (worker thread)`)
