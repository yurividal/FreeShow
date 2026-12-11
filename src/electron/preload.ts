// ----- FreeShow -----
// Expose protected methods that allow the renderer process to use the ipcRenderer without exposing the entire object

import type { IpcRendererEvent } from "electron"
import { contextBridge, ipcRenderer, webUtils } from "electron"
import type { ValidChannels } from "../types/Channels"
import { installStreamLinks } from "./streamLink"

// const maxInterval: number = 500
// const useTimeout: ValidChannels[] = ["STAGE", "REMOTE", "CONTROLLER", "OUTPUT_STREAM"]
// let lastChannel: string = ""

// wait to log messages until after intial load is done
let appLoaded = false
const LOG_MESSAGES: boolean = process.env.NODE_ENV !== "production"
const filteredChannelsData: string[] = ["PLAYING_VIDEO_STATE", "VISUALIZER_DATA", "STREAM", "BUFFER", "GET_THUMBNAIL", "ACTIVE_TIMERS", "RECEIVE_STREAM", "CHECK_RAM_USAGE", "TIMECODE_VALUE", "TIMECODE_AUDIO_DATA", "SPOTIFY_GET_STATE", "AI_AUDIO_DATA", "AI_TRANSCRIPT", "STREAM_TICK", "STREAM_LAYER"]
const filteredChannels: ValidChannels[] = ["AUDIO"]

const storedReceivers: {
    [key: string]: (e: IpcRendererEvent, args: any) => void
} = {}

contextBridge.exposeInMainWorld("api", {
    send: (channel: ValidChannels, data: any, id?: string) => {
        if (LOG_MESSAGES && appLoaded && !filteredChannels.includes(channel) && !filteredChannelsData.includes(data?.channel)) console.info("TO ELECTRON [" + channel + "]: ", data)
        // if (useTimeout.includes(channel) && data.channel === lastChannel && data.id) return

        if (channel === "MAIN" && id) debugTrackRequest(id, data?.channel)
        ipcRenderer.send(channel, data, id)

        // lastChannel = data.channel
        // setTimeout(() => (lastChannel = ""), maxInterval)
    },
    receive: (channel: ValidChannels, func: any, id?: string) => {
        const receiver = (_e: IpcRendererEvent, args: any, listenedId?: string) => {
            if (!appLoaded && channel === "MAIN" && args?.channel === "SHOWS") setTimeout(() => (appLoaded = true), 5000)
            if (LOG_MESSAGES && appLoaded && !filteredChannels.includes(channel) && !filteredChannelsData.includes(args?.channel)) console.info("TO CLIENT [" + channel + "]: ", args)

            if (channel === "MAIN" && listenedId) debugTrackReply(listenedId)

            func(args, listenedId)
        }

        if (id && storedReceivers[id]) {
            ipcRenderer.removeListener(channel, storedReceivers[id])
        }

        ipcRenderer.on(channel, receiver)
        if (id) storedReceivers[id] = receiver
    },
    removeListener: (channel: ValidChannels, id: string) => {
        if (!storedReceivers[id]) return

        ipcRenderer.removeListener(channel, storedReceivers[id])
        delete storedReceivers[id]
    },
    getListeners: () => {
        return ipcRenderer.eventNames().map((channel) => [channel.toString(), ipcRenderer.listenerCount(channel)])
    },
    // https://www.electronjs.org/blog/electron-32-0#breaking-changes
    showFilePath(file: File) {
        return webUtils.getPathForFile(file)
    }
})

// stream frames from the receive process (streamLink.ts)
installStreamLinks(ipcRenderer)

// Forward stream port directly to page to avoid extra copies over contextBridge
ipcRenderer.on("STREAM_PORT", (event) => {
    if (!event.ports?.length) return
    window.postMessage({ type: "STREAM_PORT" }, "*", [event.ports[0]])
})

ipcRenderer.on("AUDIO_PORT", (event, data) => {
    if (event.ports && event.ports.length > 0) {
        window.postMessage({ type: "AUDIO_PORT_RESPONSE", targetId: data?.targetId }, "*", [event.ports[0]])
    }
})

// ----- DEBUG BUILD: renderer side of the startup/hang logging (issue #2595, see utils/debugLog.ts) -----
// Everything is sent to the main process, which writes it to the log file.

const debugSend = (line: string) => {
    try {
        ipcRenderer.send("DEBUG_LOG", line)
    } catch (err) {
        // window is closing
    }
}

// answer the round trip ping from the main process
ipcRenderer.on("DEBUG_PING", (_e, seq: number) => ipcRenderer.send("DEBUG_PONG", seq))

// requests this window sent to the main process, and how long the answer took
const debugPending = new Map<string, { channel: string; sentAt: number; reported: boolean }>()
// ids of requests that came FROM the main process: sending with one of those is an answer, not a request
const debugIncomingIds = new Set<string>()

function debugTrackRequest(id: string, channel: string) {
    if (debugIncomingIds.has(id)) return
    debugPending.set(id, { channel: String(channel), sentAt: Date.now(), reported: false })
}

function debugTrackReply(id: string) {
    const request = debugPending.get(id)
    if (!request) {
        debugIncomingIds.add(id)
        if (debugIncomingIds.size > 500) debugIncomingIds.clear()
        return
    }

    debugPending.delete(id)
    const waited = Date.now() - request.sentAt
    if (waited >= 300) debugSend(`REQUEST SLOW: ${request.channel} was answered after ${waited}ms`)
}

setInterval(() => {
    const now = Date.now()
    debugPending.forEach((request, id) => {
        const waited = now - request.sentAt
        if (waited >= 3000 && !request.reported) {
            request.reported = true
            debugSend(`REQUEST WAITING: ${request.channel} has had no answer for ${waited}ms (${debugPending.size} request(s) waiting in this window)`)
        }
        // the app gives up after 15 seconds
        if (waited >= 20000) {
            debugSend(`REQUEST NEVER ANSWERED: ${request.channel} (normal only for requests that expect no reply)`)
            debugPending.delete(id)
        }
    })
}, 1000)

// this window's own JS thread: a timer that should fire every 250ms tells how long the thread was busy
let debugLastTick = Date.now()
setInterval(() => {
    const now = Date.now()
    const late = now - debugLastTick - 250
    debugLastTick = now
    // hidden windows get their timers slowed down on purpose
    if (late >= 300 && document.visibilityState === "visible") debugSend(`LAG: this window's JS thread was busy for about ${late}ms`)
}, 250)

window.addEventListener("error", (event) => debugSend(`JS ERROR: ${String(event.message)} (${String(event.filename)}:${event.lineno}:${event.colno})`))
window.addEventListener("unhandledrejection", (event) => debugSend(`UNHANDLED REJECTION: ${String(event.reason?.stack || event.reason).slice(0, 1500)}`))
window.addEventListener("DOMContentLoaded", () => debugSend(`DOMContentLoaded ${location.href.slice(-60)}`))
debugSend("preload running")
