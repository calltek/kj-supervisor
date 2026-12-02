/**
 * A loopback port that leads, through the agent's own VPN, to one host:port — so
 * `fetch` can reach a machine of the agent's tailnet, or a LAN behind its subnet
 * router, while the credential's secret stays here.
 *
 * The VPN of «Capacidades › Red» lives in the agent's container (a `tailscale0`
 * interface in ITS network). kj-keychain is another container, so it asks the
 * agent's launcher for a TCP connection (kj-agent-base `keychain-dial.ts`) over the
 * network they share: connect to `kj-agent-<id>`, say where, and the launcher opens
 * the connection from inside the VPN. A plain TCP forward after that — no HTTP, no
 * TLS here, so https works with the right SNI and `Host` set by the caller.
 *
 * The caller has already decided the destination may be asked for (`via` in
 * handler.ts); the launcher decides again, on its side, whether it left by the
 * tunnel. This only carries the bytes: the port is on loopback, closes with the
 * request, and leads to that one place.
 */

import type { Socket } from 'bun'

export const AGENT_DIAL_PORT = 9879

const MAX_CONNECTIONS = 8
const HANDSHAKE_TIMEOUT_MS = 30_000
const MAX_LIFETIME_MS = 5 * 60 * 1000
const MAX_PENDING_BYTES = 64 * 1024 * 1024
const MAX_REPLY_BYTES = 4096

export interface AgentForward {
    /** The loopback port to send the request to. */
    port: number
    /** Why the last connection could not be opened, in words for the operator. */
    lastError: () => string | null
    close: () => void
}

export interface AgentDialTarget {
    agent_id: number
    session: string
    token: string
    host: string
    port: number
    /** How long the forward lives; 5 minutes unless it carries something longer (an SSH session). */
    lifetime_ms?: number
}

export type OpenAgentForward = (target: AgentDialTarget) => Promise<AgentForward>

/** Where the launcher listens; only a test or a manual check changes it. */
export interface AgentDialPlace {
    address?: string
    port?: number
}

/** Where kj-keychain finds the agent on the network they share (the container's name). */
export const agentAddress = (agent_id: number): string => `kj-agent-${agent_id}`

interface Side {
    sock: Socket<Conn> | null
    queue: Buffer[]
    bytes: number
}

interface Conn {
    client: Side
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

/** The launcher's one-line answer: `{"ok":true}` or `{"error":{"code","message"}}`. */
export function parseDialReply(line: string): { ok: true } | { ok: false; message: string } {
    try {
        const body = JSON.parse(line) as { ok?: unknown; error?: { message?: unknown } }
        if (body.ok === true) return { ok: true }
        const message = body.error?.message
        if (typeof message === 'string' && message)
            return { ok: false, message: message.slice(0, 400) }
    } catch {}
    return { ok: false, message: 'El agente no ha contestado como se esperaba.' }
}

export async function openAgentForwardAt(
    target: AgentDialTarget,
    place: AgentDialPlace = {}
): Promise<AgentForward> {
    let live = 0
    let error: string | null = null
    const all = new Set<Conn>()
    const handshake = `${JSON.stringify({
        token: target.token,
        session: target.session,
        host: target.host,
        port: target.port,
    })}\n`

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
                    // Held until the launcher has said yes.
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
        let reply = Buffer.alloc(0)
        const timer = setTimeout(() => {
            if (!c.open) {
                error = 'El agente no ha abierto la conexión a tiempo.'
                shut(c)
            }
        }, HANDSHAKE_TIMEOUT_MS)
        try {
            c.up.sock = await Bun.connect<Conn>({
                hostname: place.address ?? agentAddress(target.agent_id),
                port: place.port ?? AGENT_DIAL_PORT,
                data: c,
                socket: {
                    open: (s) => {
                        s.write(handshake)
                    },
                    data: (s, chunk) => {
                        if (c.closed) {
                            s.end()
                            return
                        }
                        if (c.open) {
                            if (!send(c.client, Buffer.from(chunk))) shut(c)
                            return
                        }
                        reply = Buffer.concat([reply, Buffer.from(chunk)])
                        const nl = reply.indexOf(0x0a)
                        if (nl < 0) {
                            if (reply.length > MAX_REPLY_BYTES) {
                                error = 'El agente no ha contestado como se esperaba.'
                                shut(c)
                            }
                            return
                        }
                        clearTimeout(timer)
                        const answer = parseDialReply(reply.subarray(0, nl).toString('utf8'))
                        if (!answer.ok) {
                            error = answer.message
                            shut(c)
                            return
                        }
                        const rest = reply.subarray(nl + 1)
                        // What the caller sent while we waited goes first.
                        const early = c.up.queue
                        c.up.queue = []
                        c.up.bytes = 0
                        c.open = true
                        if (rest.length) send(c.client, rest)
                        for (const chunk of early) send(c.up, chunk)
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
            error =
                'No se ha podido hablar con el agente (¿está en marcha y es de una versión que admite salir por la VPN?).'
            shut(c)
        }
    }

    const lifetime = setTimeout(() => close(), target.lifetime_ms ?? MAX_LIFETIME_MS)
    lifetime.unref?.()
    function close(): void {
        clearTimeout(lifetime)
        for (const c of [...all]) shut(c)
        listener.stop(true)
    }

    return { port: listener.port, lastError: () => error, close }
}

export const openAgentForward: OpenAgentForward = (target) => openAgentForwardAt(target)
