/**
 * The SSH sessions kj-keychain keeps open for the agents (`ssh-session-handler.ts`):
 * one connection per agent, conversation and destination, reused by every command
 * until it sits idle. In memory only, like everything else here.
 *
 * A session belongs to the conversation that opened it: another conversation of
 * the same agent (which may be answering to someone else) never finds it.
 */

import { KeychainError } from './errors'
import type { SshConnection, SshShell } from './ssh-client'
import { ShellBuffer } from './ssh-shell-buffer'

export const MAX_SESSIONS_PER_AGENT = 4
export const IDLE_MS = 15 * 60 * 1000
export const MAX_AGE_MS = 4 * 60 * 60 * 1000

export interface LiveShell {
    channel: SshShell
    buffer: ShellBuffer
}

export interface LiveSession {
    id: string
    key: string
    agent_id: number
    conversation: string
    credential: string
    name: string | null
    host: string
    port: number
    user: string
    via: boolean
    conn: SshConnection
    /** What to hide from everything this session returns. */
    variants: string[]
    /** What is asked of the credential again on every use: its access can change between turns. */
    guard: { labels: readonly string[]; destination: boolean }
    shell: LiveShell | null
    created_at: number
    last_used: number
    release: () => void
}

export function sessionKey(parts: {
    agent_id: number
    conversation: string
    credential: string
    name: string | null
    host: string | null
    port: number | null
    user: string | null
    via: boolean
}): string {
    return JSON.stringify([
        parts.agent_id,
        parts.conversation,
        parts.credential,
        parts.name ?? '',
        parts.host ?? '',
        parts.port ?? 0,
        parts.user ?? '',
        parts.via,
    ])
}

export class SshSessions {
    private readonly byKey = new Map<string, LiveSession>()
    private readonly opening = new Map<string, Promise<LiveSession>>()
    private counter = 0

    constructor(
        private readonly now: () => number = Date.now,
        private readonly limits = {
            per_agent: MAX_SESSIONS_PER_AGENT,
            idle_ms: IDLE_MS,
            max_age_ms: MAX_AGE_MS,
        }
    ) {}

    nextId(): string {
        this.counter += 1
        return `s${this.counter}`
    }

    /** The live session for `key`, if there is one (a dead or expired one is dropped). */
    find(key: string): LiveSession | undefined {
        const session = this.byKey.get(key)
        if (!session) return undefined
        if (!session.conn.alive || this.expired(session)) {
            this.close(session)
            return undefined
        }
        return session
    }

    /** Runs `open` once for `key` however many calls arrive while it connects. */
    async getOrOpen(
        key: string,
        agent_id: number,
        open: () => Promise<LiveSession>
    ): Promise<{ session: LiveSession; reused: boolean }> {
        const live = this.find(key)
        if (live) return { session: live, reused: true }
        const pending = this.opening.get(key)
        if (pending) return { session: await pending, reused: true }
        if (this.count(agent_id) >= this.limits.per_agent) {
            throw new KeychainError(
                'KEYCHAIN_RATE_LIMITED',
                `Este agente ya tiene ${this.limits.per_agent} conexiones SSH abiertas. Cierra alguna ` +
                    '(kj-ssh … close) o reutiliza una.'
            )
        }
        const opening = open()
        this.opening.set(key, opening)
        try {
            const session = await opening
            this.byKey.set(key, session)
            session.conn.onClose(() => this.drop(session))
            return { session, reused: false }
        } finally {
            this.opening.delete(key)
        }
    }

    touch(session: LiveSession): void {
        session.last_used = this.now()
    }

    list(agent_id: number, conversation: string): LiveSession[] {
        return [...this.byKey.values()].filter(
            (s) => s.agent_id === agent_id && s.conversation === conversation && !this.expired(s)
        )
    }

    close(session: LiveSession): void {
        this.drop(session)
        try {
            session.shell?.channel.close()
        } catch {}
        try {
            session.conn.end()
        } catch {}
    }

    /** Closes the sessions that sat idle too long or lived too long. */
    sweep(): void {
        for (const session of [...this.byKey.values()]) {
            if (this.expired(session) || !session.conn.alive) this.close(session)
        }
    }

    private drop(session: LiveSession): void {
        if (this.byKey.get(session.key) === session) this.byKey.delete(session.key)
        session.shell = null
        session.release()
    }

    private count(agent_id: number): number {
        let n = 0
        for (const s of this.byKey.values()) if (s.agent_id === agent_id) n += 1
        return n + [...this.opening.keys()].filter((k) => k.startsWith(`[${agent_id},`)).length
    }

    private expired(session: LiveSession): boolean {
        const at = this.now()
        return (
            at - session.last_used > this.limits.idle_ms ||
            at - session.created_at > this.limits.max_age_ms
        )
    }
}
