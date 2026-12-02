/**
 * `POST /ssh/session`: SSH with a username and password (or a key) that the
 * agent never sees, and a connection that lasts (credenciales-por-referencia.md,
 * «SSH con sesión»; the `kj-ssh` CLI of kj-agent-base calls this).
 *
 * kj-keychain is the SSH client: it connects with the credential's user and
 * password (or its key), keeps the connection open for the conversation, and
 * runs what the agent asks over it. The password goes only to the server's host
 * and port the credential declares, and never comes back: every answer is
 * scrubbed of it, and of any other value the agent referenced.
 *
 * ```
 * { action: 'exec',  credential, host?, port?, user?, via?: 'vpn', name?,
 *   command, stdin?, cwd?, tty?, timeout_s? }
 *   → { ok, exit_code, signal, stdout, stderr, truncated, timed_out }
 * { action: 'put',   …, path, content_base64, mode? }   → { ok, bytes }
 * { action: 'get',   …, path }                          → { ok, content_base64, bytes }
 * { action: 'shell', …, text?, newline?, until?, idle_ms?, timeout_s?, ansi? }
 *   → { ok, output, closed, dropped }                    (an interactive shell that lasts)
 * { action: 'open' | 'close', … }   { action: 'list' }
 * ```
 *
 * The session is found again by what identifies it (credential, host, port,
 * user, name), so the agent keeps no id. Anywhere in `command`, `stdin` and
 * `text`, `{{kj:Credencial.campo}}` is replaced by the value, only if the server
 * is a destination of that credential too (a `sudo` password, say).
 *
 * `via: 'vpn'` goes out through the agent's own VPN (Capacidades › Red), like
 * `X-Kj-Via: vpn` in `/r`: the connection is opened by the agent's launcher from
 * inside the tunnel, and kj-keychain speaks SSH over it.
 */

import { authenticate, credentialName, readJsonObject } from './agent-request'
import { type OpenAgentForward, openAgentForward } from './agent-forward'
import {
    type CredentialRef,
    FIELD_LABELS,
    type FieldLookup,
    assertDestination,
    lookupField,
    noDestinationError,
    parsePort,
} from './credential-fields'
import { KeychainError, errorResponse } from './errors'
import { ConcurrencyLimit } from './limits'
import type { KeychainLog } from './log'
import { type LookupAll, defaultLookup, resolvePublicAddress } from './public-address'
import { extractReferences, substituteReferences } from './references'
import { collectVariants, redactBytes, redactText } from './redact'
import type { AgentTokenRegistry } from './registry'
import type { Resolve } from './resolver'
import { describeSites, normalizeHost } from './sites'
import { type ConnectSsh, type SshConnection, SshClientError, connectSsh } from './ssh-client'
import { SSH_KEY_FIELD, parseCredentialKey } from './ssh-handler'
import { ShellBuffer } from './ssh-shell-buffer'
import { type LiveSession, MAX_AGE_MS, SshSessions, sessionKey } from './ssh-sessions'
import { assertViaHost } from './via-host'

export const SSH_SESSION_PATH = '/ssh/session'

export const CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_EXEC_TIMEOUT_S = 120
export const MAX_EXEC_TIMEOUT_S = 240
export const DEFAULT_SHELL_TIMEOUT_S = 15
export const MAX_SHELL_TIMEOUT_S = 120
export const DEFAULT_IDLE_MS = 700
export const MAX_FILE_BYTES = 10 * 1024 * 1024
/** A file in base64 and a little JSON around it. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024 + Math.ceil((MAX_FILE_BYTES * 4) / 3)
export const MAX_CONCURRENT_COMMANDS = 4
/** A server that refuses the password this many times in this long is left alone. */
export const MAX_AUTH_FAILURES = 3
export const AUTH_FAILURE_WINDOW_MS = 10 * 60 * 1000

const MAX_TEXT = 255
const MAX_COMMAND = 64 * 1024
const MAX_PATH = 4096

const PIN_LABELS = ['ssh_host_key', 'host_key', 'host_key_fingerprint', 'fingerprint'] as const

export type SessionAction = 'open' | 'exec' | 'put' | 'get' | 'shell' | 'close' | 'list'
const ACTIONS: readonly SessionAction[] = ['open', 'exec', 'put', 'get', 'shell', 'close', 'list']

export interface SessionRequest {
    action: SessionAction
    credential: string | null
    host: string | null
    port: number | null
    user: string | null
    via: boolean
    name: string | null
    all: boolean
    command: string | null
    stdin: string | null
    cwd: string | null
    tty: boolean
    timeout_ms: number
    path: string | null
    content: Buffer | null
    mode: string | null
    text: string | null
    newline: boolean
    until: string | null
    idle_ms: number
    ansi: boolean
}

function bad(message: string): KeychainError {
    return new KeychainError('KEYCHAIN_BAD_REQUEST', message)
}

function optionalText(value: unknown, what: string, max = MAX_TEXT): string | null {
    if (value === undefined || value === null) return null
    if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
        throw bad(`${what} no es válido.`)
    }
    const text = value.trim()
    return text ? text : null
}

function optionalHost(value: unknown, what: string): string | null {
    const text = optionalText(value, what)
    if (text === null) return null
    const host = normalizeHost(text)
    if (!host || /[\s/@?#]/.test(host)) throw bad(`${what} no es válido.`)
    return host
}

/**
 * With no `host` in the request or in the credential, the server is the credential's
 * destination, when there is only one and it names a machine: with several, or a
 * wildcard, there is no guessing. Null when the credential declares none.
 */
function destinationHost(label: string, lookups: FieldLookup[]): string | null {
    const sites = lookups.flatMap((l) => (l.status === 'found' ? [l.sites] : []))
    const declared = sites.find((s) => s.length > 0)
    if (!declared) return null
    const [only, ...others] = declared
    if (only && !others.length && !only.subdomains) {
        return optionalHost(only.host, `El destino de ${label}`)
    }
    throw new KeychainError(
        'KEYCHAIN_NO_FIELD',
        `La credencial ${label} admite varios servidores (${describeSites(declared)}). ` +
            'Di a cuál te conectas con --host.'
    )
}

function seconds(value: unknown, fallback: number, max: number, what: string): number {
    if (value === undefined || value === null) return fallback * 1000
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        throw bad(`${what} tiene que ser un número de segundos (1 a ${max}).`)
    }
    return Math.min(Math.floor(value), max) * 1000
}

function requiredPath(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > MAX_PATH || value.includes('\0')) {
        throw bad('Falta la ruta del fichero en el servidor (path).')
    }
    return value
}

export function parseSessionRequest(body: Record<string, unknown>): SessionRequest {
    if ('password' in body || 'pass' in body) {
        throw bad(
            'La contraseña nunca va en la petición: la pone Kujira desde la credencial. Quita el campo.'
        )
    }
    const action = body.action
    if (typeof action !== 'string' || !ACTIONS.includes(action as SessionAction)) {
        throw bad(`action tiene que ser una de: ${ACTIONS.join(', ')}.`)
    }
    const all = body.all === true
    const credential =
        action === 'list' || (action === 'close' && all) ? null : credentialName(body.credential)
    if (body.via !== undefined && body.via !== null && body.via !== 'vpn') {
        throw bad('via sólo admite «vpn»: la VPN del agente (Capacidades › Red).')
    }
    const name = optionalText(body.name, 'El nombre de la sesión', 40)
    if (name !== null && !/^[\w.-]+$/.test(name)) throw bad('El nombre de la sesión no es válido.')

    const req: SessionRequest = {
        action: action as SessionAction,
        credential,
        host: optionalHost(body.host, 'El host'),
        port: parsePort(body.port, 'la conexión SSH'),
        user: optionalText(body.user, 'El usuario'),
        via: body.via === 'vpn',
        name,
        all,
        command: null,
        stdin: null,
        cwd: null,
        tty: body.tty === true,
        timeout_ms: DEFAULT_EXEC_TIMEOUT_S * 1000,
        path: null,
        content: null,
        mode: null,
        text: null,
        newline: body.newline !== false,
        until: null,
        idle_ms: DEFAULT_IDLE_MS,
        ansi: body.ansi === true,
    }

    if (action === 'exec') {
        if (typeof body.command !== 'string' || !body.command.trim()) throw bad('Falta el comando.')
        if (body.command.length > MAX_COMMAND) throw bad('El comando es demasiado largo.')
        req.command = body.command
        if (body.stdin !== undefined && body.stdin !== null) {
            if (typeof body.stdin !== 'string') throw bad('stdin tiene que ser texto.')
            req.stdin = body.stdin
        }
        req.cwd = optionalText(body.cwd, 'El directorio (cwd)', MAX_PATH)
        req.timeout_ms = seconds(
            body.timeout_s,
            DEFAULT_EXEC_TIMEOUT_S,
            MAX_EXEC_TIMEOUT_S,
            'timeout_s'
        )
    } else if (action === 'put') {
        req.path = requiredPath(body.path)
        if (
            typeof body.content_base64 !== 'string' ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(body.content_base64)
        ) {
            throw bad('Falta el contenido del fichero (content_base64).')
        }
        const content = Buffer.from(body.content_base64, 'base64')
        if (content.length > MAX_FILE_BYTES) {
            throw new KeychainError(
                'KEYCHAIN_REQUEST_TOO_LARGE',
                'El fichero pasa de 10 MB: comprímelo o pártelo.'
            )
        }
        req.content = content
        if (body.mode !== undefined && body.mode !== null) {
            if (typeof body.mode !== 'string' || !/^[0-7]{3,4}$/.test(body.mode)) {
                throw bad('mode tiene que ser octal (644, 0755…).')
            }
            req.mode = body.mode
        }
        req.timeout_ms = seconds(
            body.timeout_s,
            DEFAULT_EXEC_TIMEOUT_S,
            MAX_EXEC_TIMEOUT_S,
            'timeout_s'
        )
    } else if (action === 'get') {
        req.path = requiredPath(body.path)
        req.timeout_ms = seconds(
            body.timeout_s,
            DEFAULT_EXEC_TIMEOUT_S,
            MAX_EXEC_TIMEOUT_S,
            'timeout_s'
        )
    } else if (action === 'shell') {
        if (body.text !== undefined && body.text !== null) {
            if (typeof body.text !== 'string' || body.text.length > MAX_COMMAND) {
                throw bad('text tiene que ser texto de hasta 64 KB.')
            }
            req.text = body.text
        }
        req.until = optionalText(body.until, 'until', 200)
        if (body.idle_ms !== undefined && body.idle_ms !== null) {
            if (!Number.isInteger(body.idle_ms) || (body.idle_ms as number) < 100) {
                throw bad('idle_ms tiene que ser un entero de al menos 100.')
            }
            req.idle_ms = Math.min(body.idle_ms as number, 10_000)
        }
        req.timeout_ms = seconds(
            body.timeout_s,
            DEFAULT_SHELL_TIMEOUT_S,
            MAX_SHELL_TIMEOUT_S,
            'timeout_s'
        )
    }
    return req
}

/** A path as the remote shell takes it: quoted, except a leading `~` that must expand. */
export function remotePath(path: string): string {
    const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    if (path === '~') return '"$HOME"'
    if (path.startsWith('~/')) return `"$HOME"/${quote(path.slice(2))}`
    return quote(path)
}

const found = (l: FieldLookup): string | null => (l.status === 'found' ? l.value : null)

/** Failed logins per agent, credential and server: a wrong password must not lock an account. */
export class AuthFailures {
    private readonly failures = new Map<string, number[]>()

    constructor(private readonly now: () => number = Date.now) {}

    private recent(key: string): number[] {
        const since = this.now() - AUTH_FAILURE_WINDOW_MS
        const list = (this.failures.get(key) ?? []).filter((at) => at > since)
        if (list.length) this.failures.set(key, list)
        else this.failures.delete(key)
        return list
    }

    refuse(key: string, credential: string, host: string): void {
        if (this.recent(key).length >= MAX_AUTH_FAILURES) {
            throw new KeychainError(
                'KEYCHAIN_RATE_LIMITED',
                `${host} ha rechazado ${MAX_AUTH_FAILURES} veces seguidas el acceso con «${credential}». ` +
                    'No se vuelve a intentar durante unos minutos para no bloquear la cuenta: ' +
                    'revisa el usuario y la contraseña en Credenciales.'
            )
        }
    }

    fail(key: string): void {
        this.failures.set(key, [...this.recent(key), this.now()])
    }

    ok(key: string): void {
        this.failures.delete(key)
    }
}

export interface SshSessionHandlerDeps {
    registry: AgentTokenRegistry
    resolve: Resolve
    log: KeychainLog
    lookup?: LookupAll
    connect?: ConnectSsh
    forward?: OpenAgentForward
    sessions?: SshSessions
    failures?: AuthFailures
}

interface Caller {
    agent_id: number
    session: string
    token: string
}

export function createSshSessionHandler(deps: SshSessionHandlerDeps) {
    const lookup = deps.lookup ?? defaultLookup
    const connect = deps.connect ?? connectSsh
    const doForward = deps.forward ?? openAgentForward
    const failures = deps.failures ?? new AuthFailures()
    const slots = new ConcurrencyLimit(MAX_CONCURRENT_COMMANDS, 'comandos SSH')
    let sessions = deps.sessions
    if (!sessions) {
        sessions = new SshSessions()
        const owned = sessions
        setInterval(() => owned.sweep(), 60_000).unref?.()
    }
    const store = sessions

    return async function handleSshSession(request: Request): Promise<Response> {
        let agent_id: number | null = null
        let action = 'unknown'
        try {
            const auth = authenticate(request, deps.registry)
            agent_id = auth.agent_id
            const caller: Caller = {
                ...auth,
                token: request.headers.get('x-kj-token') ?? '',
            }
            const req = parseSessionRequest(await readJsonObject(request, MAX_BODY_BYTES))
            action = req.action

            if (req.action === 'list') {
                const now = Date.now()
                return Response.json({
                    ok: true,
                    sessions: store.list(caller.agent_id, caller.session).map((s) => ({
                        credential: s.credential,
                        name: s.name,
                        host: s.host,
                        port: s.port,
                        user: s.user,
                        via: s.via ? 'vpn' : null,
                        shell: s.shell !== null,
                        idle_s: Math.round((now - s.last_used) / 1000),
                        age_s: Math.round((now - s.created_at) / 1000),
                    })),
                })
            }
            if (req.action === 'close') return closeSessions(caller, req)

            const { session, reused } = await ensureSession(caller, req)
            store.touch(session)
            const ctx = { caller, session }
            switch (req.action) {
                case 'open':
                    return Response.json({
                        ok: true,
                        host: session.host,
                        port: session.port,
                        user: session.user,
                        fingerprint: session.conn.fingerprint,
                        reused,
                    })
                case 'exec':
                    return await doExec(ctx, req, reused)
                case 'put':
                    return await doPut(ctx, req)
                case 'get':
                    return await doGet(ctx, req)
                case 'shell':
                    return await doShell(ctx, req)
            }
            throw bad('Acción desconocida.')
        } catch (error) {
            if (error instanceof KeychainError) {
                deps.log('warn', 'ssh session refused', {
                    agent_id,
                    action,
                    code: error.code,
                    status: error.status,
                })
                return errorResponse(error)
            }
            deps.log('error', 'ssh session failed', { agent_id, action })
            return errorResponse(
                new KeychainError(
                    'KEYCHAIN_UNAVAILABLE',
                    'No se ha podido completar la operación SSH.'
                )
            )
        }
    }

    function keyOf(caller: Caller, req: SessionRequest): string {
        return sessionKey({
            agent_id: caller.agent_id,
            conversation: caller.session,
            credential: req.credential ?? '',
            name: req.name,
            host: req.host,
            port: req.port,
            user: req.user,
            via: req.via,
        })
    }

    function closeSessions(caller: Caller, req: SessionRequest): Response {
        let closed = 0
        if (req.all) {
            for (const s of store.list(caller.agent_id, caller.session)) {
                store.close(s)
                closed += 1
            }
        } else {
            const s = store.find(keyOf(caller, req))
            if (s) {
                store.close(s)
                closed = 1
            }
        }
        deps.log('info', 'ssh session closed', { agent_id: caller.agent_id, closed })
        return Response.json({ ok: true, closed })
    }

    /** The open session for this request, or a new one: found again by what identifies it. */
    async function ensureSession(
        caller: Caller,
        req: SessionRequest
    ): Promise<{ session: LiveSession; reused: boolean }> {
        const key = keyOf(caller, req)
        const live = store.find(key)
        if (live) {
            await recheck(caller, live)
            return { session: live, reused: true }
        }
        return store.getOrOpen(key, caller.agent_id, () => openSession(caller, req, key))
    }

    /**
     * Whoever may use the credential is decided per turn, and a session lasts longer
     * than a turn: every use asks again (the resolver caches for a minute).
     */
    async function recheck(caller: Caller, live: LiveSession): Promise<void> {
        const ref: CredentialRef = {
            agent_id: caller.agent_id,
            conversation_session_id: caller.session,
            credential: live.credential,
        }
        try {
            const again = await lookupField(deps.resolve, ref, live.guard.labels)
            if (again.status === 'no_destination')
                throw noDestinationError(live.credential, live.host)
            if (again.status !== 'found') {
                throw new KeychainError(
                    'KEYCHAIN_NO_FIELD',
                    `La credencial «${live.credential}» ya no tiene lo que usaba esta conexión.`
                )
            }
            if (live.guard.destination) assertDestination(live.credential, live.host, again.sites)
        } catch (error) {
            store.close(live)
            throw error
        }
    }

    async function openSession(
        caller: Caller,
        req: SessionRequest,
        key: string
    ): Promise<LiveSession> {
        const credential = req.credential ?? ''
        const label = `«${credential}»`
        const ref: CredentialRef = {
            agent_id: caller.agent_id,
            conversation_session_id: caller.session,
            credential,
        }
        // Every field at once: each is a round trip to the backend.
        const [hostF, portF, userF, passF, keyF, pinF] = await Promise.all([
            lookupField(deps.resolve, ref, FIELD_LABELS.host),
            lookupField(deps.resolve, ref, FIELD_LABELS.port),
            lookupField(deps.resolve, ref, FIELD_LABELS.user),
            lookupField(deps.resolve, ref, FIELD_LABELS.password),
            lookupField(deps.resolve, ref, [SSH_KEY_FIELD]),
            lookupField(deps.resolve, ref, PIN_LABELS),
        ])
        const missing = (what: string, flag: string, lookup: FieldLookup) =>
            new KeychainError(
                'KEYCHAIN_NO_FIELD',
                lookup.status === 'no_destination'
                    ? `Kujira no lee ${what} de ${label} porque la credencial no tiene destinos. Pásalo con ${flag}.`
                    : `La credencial ${label} no tiene ${what}. Pásalo con ${flag}.`
            )
        const host =
            req.host ??
            optionalHost(found(hostF), `El host de ${label}`) ??
            destinationHost(label, [passF, userF, keyF])
        if (!host) throw missing('el host', '--host', hostF)
        const user = req.user ?? found(userF)
        if (!user) throw missing('el usuario', '--user', userF)

        const password = found(passF)
        const key_ = found(keyF)
        if (password === null && key_ === null) {
            if (passF.status === 'no_destination') throw noDestinationError(credential, host)
            throw new KeychainError(
                'KEYCHAIN_NO_FIELD',
                `La credencial ${label} no tiene contraseña ni clave SSH. Pide al operador que la añada en Credenciales.`
            )
        }
        const sshKey = key_ === null ? undefined : parseCredentialKey(credential, key_)

        // 1. A password only goes to a destination of its credential, and only to the port
        // the credential says (or 22): another port of the same machine could be a listener
        // of whoever has a shell there. A key signs the session, so it has no such need.
        const credentialPort = parsePort(found(portF), label)
        let port: number
        if (password !== null && passF.status === 'found') {
            assertDestination(credential, host, passF.sites)
            port = credentialPort ?? 22
            if (req.port !== null && req.port !== port) {
                throw new KeychainError(
                    'KEYCHAIN_WRONG_SITE',
                    `La contraseña de ${label} sólo va al puerto ${port}` +
                        `${credentialPort ? '' : ' (el de SSH por defecto; la credencial no dice otro)'}, ` +
                        `no al ${req.port}. Si es otro, pide al operador que lo ponga en la credencial.`
                )
            }
        } else {
            port = req.port ?? credentialPort ?? 22
        }

        const failKey = JSON.stringify([caller.agent_id, credential, host, port])
        failures.refuse(failKey, credential, host)

        // 2. Where the connection goes out: the agent's VPN, or a public/LAN address checked now.
        let address: string
        let connectPort: number
        let release: () => void = () => {}
        let lastError: () => string | null = () => null
        if (req.via) {
            assertViaHost(host)
            let forward: Awaited<ReturnType<OpenAgentForward>>
            try {
                forward = await doForward({
                    agent_id: caller.agent_id,
                    session: caller.session,
                    token: caller.token,
                    host,
                    port,
                    lifetime_ms: MAX_AGE_MS + 60_000,
                })
            } catch {
                throw new KeychainError(
                    'KEYCHAIN_TUNNEL_FAILED',
                    'No se ha podido preparar la salida por la VPN del agente ahora mismo.'
                )
            }
            let released = false
            release = () => {
                if (released) return
                released = true
                forward.close()
            }
            lastError = forward.lastError
            address = '127.0.0.1'
            connectPort = forward.port
        } else {
            address = (await resolvePublicAddress(host, lookup)).address
            connectPort = port
        }

        // 3. Our own SSH client, end to end.
        let conn: SshConnection
        try {
            conn = await connect({
                address,
                port: connectPort,
                host,
                host_port: port,
                username: user,
                ...(password !== null ? { password } : {}),
                ...(sshKey ? { key: sshKey } : {}),
                pinned_fingerprint: found(pinF),
                timeout_ms: CONNECT_TIMEOUT_MS,
            })
        } catch (error) {
            release()
            if (
                error instanceof SshClientError &&
                (error.reason === 'auth' || error.reason === 'prompt')
            ) {
                failures.fail(failKey)
            }
            throw sshError(error, { label, host, port, user, via: lastError() })
        }
        failures.ok(failKey)
        deps.log('info', 'ssh session opened', { agent_id: caller.agent_id, host, via: req.via })

        const now = Date.now()
        return {
            id: store.nextId(),
            key,
            agent_id: caller.agent_id,
            conversation: caller.session,
            credential,
            name: req.name,
            host,
            port,
            user,
            via: req.via,
            conn,
            variants: collectVariants(password !== null ? [password] : []),
            guard: {
                labels: password !== null ? FIELD_LABELS.password : [SSH_KEY_FIELD],
                destination: password !== null,
            },
            shell: null,
            created_at: now,
            last_used: now,
            release,
        }
    }

    /** `{{kj:Cred.field}}` replaced by the value, only where the server is a destination of that credential. */
    async function fillReferences(
        caller: Caller,
        session: LiveSession,
        text: string
    ): Promise<{ text: string; secrets: string[] }> {
        const refs = extractReferences(text)
        if (refs === null) {
            throw new KeychainError(
                'KEYCHAIN_BAD_REFERENCE',
                'Una referencia {{kj:…}} no está bien escrita: es {{kj:<credencial>.<campo>}}.'
            )
        }
        if (!refs.length) return { text, secrets: [] }
        const values = new Map<string, string>()
        const byKey = new Map<string, Promise<Awaited<ReturnType<Resolve>>>>()
        for (const r of refs) {
            const k = JSON.stringify([r.credential, r.field])
            if (!byKey.has(k)) {
                byKey.set(
                    k,
                    deps.resolve({
                        agent_id: caller.agent_id,
                        conversation_session_id: caller.session,
                        credential: r.credential,
                        field: r.field,
                        host: session.host,
                    })
                )
            }
        }
        for (const r of refs) {
            const ack = await byKey.get(JSON.stringify([r.credential, r.field]))
            if (!ack) continue
            if (!ack.ok) throw new KeychainError(ack.code, ack.message)
            assertDestination(r.credential, session.host, ack.sites)
            values.set(r.raw, ack.value)
        }
        return { text: substituteReferences(text, values), secrets: [...values.values()] }
    }

    async function doExec(
        ctx: { caller: Caller; session: LiveSession },
        req: SessionRequest,
        reused: boolean
    ): Promise<Response> {
        const { caller, session } = ctx
        const command = await fillReferences(caller, session, req.command ?? '')
        const stdin = req.stdin === null ? null : await fillReferences(caller, session, req.stdin)
        const line = req.cwd ? `cd ${remotePath(req.cwd)} && ${command.text}` : command.text
        const variants = collectVariants([
            ...session.variants,
            ...command.secrets,
            ...(stdin?.secrets ?? []),
        ])
        const result = await run(caller, () =>
            session.conn.exec(line, {
                ...(stdin ? { stdin: Buffer.from(stdin.text, 'utf8') } : {}),
                tty: req.tty,
                timeout_ms: req.timeout_ms,
            })
        )
        deps.log('info', 'ssh exec', {
            agent_id: caller.agent_id,
            host: session.host,
            exit_code: result.exit_code,
        })
        return Response.json({
            ok: true,
            exit_code: result.exit_code,
            signal: result.signal,
            stdout: redactText(result.stdout.toString('utf8'), variants),
            stderr: redactText(result.stderr.toString('utf8'), variants),
            truncated: result.truncated,
            timed_out: result.timed_out,
            reused,
        })
    }

    async function doPut(
        ctx: { caller: Caller; session: LiveSession },
        req: SessionRequest
    ): Promise<Response> {
        const { caller, session } = ctx
        const target = remotePath(req.path ?? '')
        const line = req.mode ? `cat > ${target} && chmod ${req.mode} ${target}` : `cat > ${target}`
        const result = await run(caller, () =>
            session.conn.exec(line, {
                stdin: req.content ?? Buffer.alloc(0),
                timeout_ms: req.timeout_ms,
            })
        )
        if (result.exit_code !== 0)
            throw transferError('subir', session, result.stderr, result.timed_out)
        deps.log('info', 'ssh put', { agent_id: caller.agent_id, host: session.host })
        return Response.json({ ok: true, bytes: req.content?.length ?? 0 })
    }

    async function doGet(
        ctx: { caller: Caller; session: LiveSession },
        req: SessionRequest
    ): Promise<Response> {
        const { caller, session } = ctx
        const result = await run(caller, () =>
            session.conn.exec(`cat ${remotePath(req.path ?? '')}`, {
                timeout_ms: req.timeout_ms,
                max_bytes: MAX_FILE_BYTES + 1,
            })
        )
        if (result.exit_code !== 0)
            throw transferError('bajar', session, result.stderr, result.timed_out)
        if (result.stdout.length > MAX_FILE_BYTES) {
            throw new KeychainError(
                'KEYCHAIN_RESPONSE_TOO_LARGE',
                'El fichero pasa de 10 MB: comprímelo o bájalo por partes (head -c / tail -c).'
            )
        }
        deps.log('info', 'ssh get', { agent_id: caller.agent_id, host: session.host })
        const body = redactBytes(new Uint8Array(result.stdout), session.variants)
        return Response.json({
            ok: true,
            bytes: body.length,
            content_base64: Buffer.from(body).toString('base64'),
        })
    }

    async function doShell(
        ctx: { caller: Caller; session: LiveSession },
        req: SessionRequest
    ): Promise<Response> {
        const { caller, session } = ctx
        let shell = session.shell
        if (shell?.buffer.closed && !shell.buffer.pending()) {
            session.shell = null
            shell = null
        }
        if (!shell) {
            const buffer = new ShellBuffer()
            let channel: Awaited<ReturnType<SshConnection['shell']>>
            try {
                channel = await session.conn.shell()
            } catch (error) {
                throw sshError(error, {
                    label: `«${session.credential}»`,
                    host: session.host,
                    port: session.port,
                    user: session.user,
                    via: null,
                })
            }
            channel.onData((chunk) => buffer.push(chunk))
            channel.onClose(() => buffer.close())
            shell = { channel, buffer }
            session.shell = shell
        }
        const filled = req.text === null ? null : await fillReferences(caller, session, req.text)
        const variants = collectVariants([...session.variants, ...(filled?.secrets ?? [])])
        // The secrets of what was just typed are hidden for the rest of the shell's life too:
        // its echo may arrive after this answer.
        if (filled?.secrets.length) {
            session.variants = collectVariants([...session.variants, ...filled.secrets])
        }
        if (filled !== null) {
            if (shell.buffer.closed) {
                throw new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    'La shell se ha cerrado: abre otra con el siguiente envío.'
                )
            }
            shell.channel.write(filled.text + (req.newline ? '\n' : ''))
        }
        await waitForOutput(shell.buffer, {
            until: req.until,
            idle_ms: req.idle_ms,
            timeout_ms: req.timeout_ms,
        })
        const output = shell.buffer.take(variants, req.ansi)
        deps.log('info', 'ssh shell', { agent_id: caller.agent_id, host: session.host })
        return Response.json({
            ok: true,
            output,
            closed: shell.buffer.closed,
            dropped: shell.buffer.dropped,
        })
    }

    /** One command at a time per slot; the connection's own timeout is the command's. */
    async function run<T>(caller: Caller, fn: () => Promise<T>): Promise<T> {
        const release = slots.acquire(caller.agent_id)
        try {
            return await fn()
        } catch (error) {
            if (error instanceof SshClientError) {
                throw new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    `Se ha perdido la conexión SSH: ${error.message}.`
                )
            }
            throw error
        } finally {
            release()
        }
    }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Waits for what an interactive shell prints in answer to what was just typed:
 * until `until` shows up, or the output has settled (nothing new for `idle_ms`),
 * or the time is up.
 */
export async function waitForOutput(
    buffer: ShellBuffer,
    options: { until: string | null; idle_ms: number; timeout_ms: number },
    now: () => number = Date.now
): Promise<void> {
    const started = now()
    for (;;) {
        await sleep(40)
        const pending = buffer.pending()
        if (options.until && pending.includes(options.until)) return
        if (buffer.closed) return
        const quiet = now() - Math.max(buffer.lastAt, started)
        if (pending.length > 0 && quiet >= options.idle_ms) return
        if (now() - started >= options.timeout_ms) return
    }
}

function transferError(
    what: 'subir' | 'bajar',
    session: LiveSession,
    stderr: Buffer,
    timedOut: boolean
): KeychainError {
    const detail = redactText(stderr.toString('utf8').trim().slice(0, 300), session.variants)
    return new KeychainError(
        'KEYCHAIN_SSH_FAILED',
        timedOut
            ? `No se ha podido ${what} el fichero en ${session.host}: tarda demasiado.`
            : `No se ha podido ${what} el fichero en ${session.host}${detail ? `: ${detail}` : '.'}`
    )
}

/** Why a connection did not open, in words for the operator. */
export function sshError(
    error: unknown,
    where: { label: string; host: string; port: number; user: string; via: string | null }
): KeychainError {
    const there = `${where.host}:${where.port}`
    if (error instanceof SshClientError) {
        switch (error.reason) {
            case 'auth':
                return new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    `${there} no ha aceptado el usuario «${where.user}» y la contraseña (o la clave) de ${where.label}. ` +
                        'Pide al operador que los revise en Credenciales.'
                )
            case 'prompt':
                return new KeychainError('KEYCHAIN_SSH_FAILED', `${there}: ${error.message}.`)
            case 'host_key':
                return new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    `La clave de ${there} no es la que Kujira recordaba: no se ha enviado nada. Si el servidor ` +
                        'se ha reinstalado, avisa al operador; si no, alguien se está haciendo pasar por él.'
                )
            case 'pinned':
                return new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    `La clave de ${there} no es la que fija ${where.label}: no se ha enviado nada.`
                )
            case 'timeout':
                return new KeychainError('KEYCHAIN_SSH_FAILED', `${there} no contesta.`)
            case 'channel':
                return new KeychainError('KEYCHAIN_SSH_FAILED', `${there}: ${error.message}.`)
            default:
                return new KeychainError(
                    'KEYCHAIN_SSH_FAILED',
                    where.via
                        ? `No se llega a ${there} por la VPN del agente: ${where.via}`
                        : `No se llega a ${there} (${error.message}).`
                )
        }
    }
    return new KeychainError('KEYCHAIN_SSH_FAILED', `No se ha podido hablar con ${there}.`)
}
