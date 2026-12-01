/**
 * A loopback port that leads, through the tailnet node's SOCKS5, to one
 * host:port — so `fetch` (which cannot speak SOCKS5) can reach a machine of the
 * tailnet or a LAN behind its subnet router. A plain TCP forward: it parses no
 * HTTP and no TLS, so https works with the right SNI and `Host` set by the
 * caller.
 *
 * The caller has already decided the address may be dialed (`via` in
 * handler.ts: a tailnet address, or a private one inside an announced route).
 * This only carries the bytes. Anything that reaches the port — only this
 * container can, and only while the request runs — goes to that one place and
 * nowhere else, and the forward closes when the request ends.
 */

import type { Socket } from 'bun'

import {
    SOCKS_GREETING,
    SocksError,
    describeSocksReply,
    socksConnectRequest,
    socksReplyLength,
} from './connect-target'

const MAX_CONNECTIONS = 8
const HANDSHAKE_TIMEOUT_MS = 20_000
const MAX_LIFETIME_MS = 5 * 60 * 1000
const MAX_PENDING_BYTES = 64 * 1024 * 1024

export interface Forward {
    /** The loopback port to send the request to. */
    port: number
    /** Why the last connection could not be opened, in words for the operator. */
    lastError: () => string | null
    close: () => void
}

export type OpenForward = (socksPort: number, host: string, port: number) => Promise<Forward>

interface Side {
    sock: Socket<Conn> | null
    queue: Buffer[]
    bytes: number
}

interface Conn {
    /** The caller's side (the local port). */
    client: Side
    /** The SOCKS5 side. */
    up: Side
    open: boolean
    closed: boolean
}

function send(side: Side, chunk: Buffer): boolean {
    if (!side.sock) return true
    if (side.queue.length) {
        side.queue.push(chunk)
        side.bytes += chunk.length
        return side.bytes <= MAX_PENDING_BYTES
    }
    const written = side.sock.write(chunk)
    if (written < chunk.length) {
        const rest = chunk.subarray(Math.max(written, 0))
        side.queue.push(rest)
        side.bytes += rest.length
    }
    return side.bytes <= MAX_PENDING_BYTES
}

function flush(side: Side): void {
    if (!side.sock) return
    while (side.queue.length) {
        const chunk = side.queue[0] as Buffer
        const written = side.sock.write(chunk)
        if (written < chunk.length) {
            side.queue[0] = chunk.subarray(Math.max(written, 0))
            side.bytes -= Math.max(written, 0)
            return
        }
        side.bytes -= chunk.length
        side.queue.shift()
    }
}

export const openForward: OpenForward = async (socksPort, host, port) => {
    let live = 0
    let error: string | null = null
    const all = new Set<Conn>()

    const shut = (c: Conn) => {
        if (c.closed) return
        c.closed = true
        all.delete(c)
        try {
            c.up.sock?.end()
        } catch {}
        try {
            c.client.sock?.end()
        } catch {}
    }

    const listener = Bun.listen<Conn>({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
            open(client) {
                const conn: Conn = {
                    client: { sock: client, queue: [], bytes: 0 },
                    up: { sock: null, queue: [], bytes: 0 },
                    open: false,
                    closed: false,
                }
                client.data = conn
                if (live >= MAX_CONNECTIONS) {
                    error = 'Demasiadas conexiones abiertas por la VPN a la vez.'
                    shut(conn)
                    return
                }
                live += 1
                all.add(conn)
                void connectUp(conn)
            },
            data(client, chunk) {
                const c = client.data
                if (!c || c.closed) return
                const bytes = Buffer.from(chunk)
                if (c.open) {
                    if (!send(c.up, bytes)) shut(c)
                } else {
                    // Held until the SOCKS5 side is open.
                    c.up.queue.push(bytes)
                    c.up.bytes += bytes.length
                    if (c.up.bytes > MAX_PENDING_BYTES) shut(c)
                }
            },
            drain(client) {
                if (client.data) flush(client.data.client)
            },
            close(client) {
                if (client.data) {
                    live = Math.max(0, live - 1)
                    shut(client.data)
                }
            },
            error(client) {
                if (client.data) shut(client.data)
            },
        },
    })

    async function connectUp(c: Conn): Promise<void> {
        let phase: 'greet' | 'connect' | 'open' = 'greet'
        let buf = Buffer.alloc(0)
        const timer = setTimeout(() => {
            if (phase !== 'open') {
                error = 'La VPN no ha abierto la conexión a tiempo.'
                shut(c)
            }
        }, HANDSHAKE_TIMEOUT_MS)
        try {
            c.up.sock = await Bun.connect<Conn>({
                hostname: '127.0.0.1',
                port: socksPort,
                data: c,
                socket: {
                    open: (s) => {
                        s.write(SOCKS_GREETING)
                    },
                    data: (s, chunk) => {
                        if (c.closed) {
                            s.end()
                            return
                        }
                        if (phase === 'open') {
                            if (!send(c.client, Buffer.from(chunk))) shut(c)
                            return
                        }
                        buf = Buffer.concat([buf, Buffer.from(chunk)])
                        try {
                            if (phase === 'greet') {
                                if (buf.length < 2) return
                                if (buf[0] !== 5 || buf[1] !== 0) throw new SocksError(-1)
                                buf = buf.subarray(2)
                                phase = 'connect'
                                s.write(socksConnectRequest(host, port))
                            }
                            if (phase === 'connect') {
                                const length = socksReplyLength(buf)
                                if (length === null) return
                                const rest = buf.subarray(length)
                                buf = Buffer.alloc(0)
                                phase = 'open'
                                clearTimeout(timer)
                                // What the caller sent while we connected goes first.
                                const early = c.up.queue
                                c.up.queue = []
                                c.up.bytes = 0
                                c.open = true
                                if (rest.length) send(c.client, rest)
                                for (const chunk of early) send(c.up, chunk)
                            }
                        } catch (e) {
                            clearTimeout(timer)
                            const reply = e instanceof SocksError ? e.reply : -1
                            error = `No se ha podido conectar con ${host}:${port}: ${describeSocksReply(reply)}.`
                            shut(c)
                        }
                    },
                    drain: (s) => {
                        if (s.data) flush(s.data.up)
                    },
                    close: () => {
                        clearTimeout(timer)
                        shut(c)
                    },
                    error: () => {
                        clearTimeout(timer)
                        shut(c)
                    },
                },
            })
        } catch {
            clearTimeout(timer)
            error = 'La VPN no responde ahora mismo.'
            shut(c)
        }
    }

    const lifetime = setTimeout(() => close(), MAX_LIFETIME_MS)
    lifetime.unref?.()
    function close(): void {
        clearTimeout(lifetime)
        for (const c of [...all]) shut(c)
        listener.stop(true)
    }

    return { port: listener.port, lastError: () => error, close }
}
