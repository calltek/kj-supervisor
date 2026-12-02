/**
 * `POST /smb`: a Windows share (SMB) with a password the agent never sees
 * (credenciales-por-referencia.md; the `kj-smb` CLI of kj-agent-base calls
 * this).
 *
 * ```
 * { credential, action: 'ls'|'get'|'put'|'mkdir', share, path?, host?,
 *   via?: 'vpn', content_base64? }
 * → ls:  { ok: true, entries: [{ name, dir, size, modified }] }
 * → get: { ok: true, name, size, content_base64 }
 * → put / mkdir: { ok: true }
 * ```
 *
 * kj-keychain runs `smbclient` itself with the credential's user and password
 * (the password in its environment, never on a command line), so neither the
 * password nor the connection enters the agent's container. The server is the
 * credential's host, or one the body names that is one of its destinations;
 * directly it must not be a local, link or reserved address, and through the
 * agent's VPN (`via: 'vpn'`) a machine of its tailnet or a private network
 * behind one of its subnet routers. Paths are checked so they can't become
 * another smbclient command (`;`, `!`, quotes, `..`).
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isBlockedAddress, isPrivateLan } from './addresses'
import { type OpenAgentForward, openAgentForward } from './agent-forward'
import { authenticate, credentialName, readJsonObject } from './agent-request'
import { isTailnetHost } from './connect-target'
import {
    type CredentialRef,
    FIELD_LABELS,
    assertDestination,
    lookupField,
    noDestinationError,
} from './credential-fields'
import { KeychainError, errorResponse } from './errors'
import { ConcurrencyLimit } from './limits'
import type { KeychainLog } from './log'
import { type LookupAll, defaultLookup, resolvePublicAddress } from './public-address'
import { collectVariants, redactJson, redactText } from './redact'
import type { AgentTokenRegistry } from './registry'
import type { Resolve } from './resolver'
import { normalizeHost } from './sites'

export const SMB_PATH = '/smb'

/** Transfers of one agent running at once. */
export const MAX_CONCURRENT_SMB = 4
/** A file up or down, at most. */
export const MAX_SMB_FILE_BYTES = 10 * 1024 * 1024
/** The body of a put: the file in base64 plus a little. */
const MAX_BODY_BYTES = Math.ceil((MAX_SMB_FILE_BYTES * 4) / 3) + 64 * 1024
const TIMEOUT_MS = 120_000
const SMB_PORT = 445
const MAX_ENTRIES = 2000

const DOMAIN_LABELS = ['domain', 'workgroup', 'dominio'] as const

export type SmbAction = 'ls' | 'get' | 'put' | 'mkdir'

export interface SmbRequest {
    credential: string
    action: SmbAction
    share: string
    path: string
    host: string | null
    via: 'vpn' | null
    content: Buffer | null
}

/** What runs smbclient: argv, env, and its output. Swapped in tests. */
export type RunSmbClient = (
    args: string[],
    env: Record<string, string>,
    timeoutMs: number
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>

export interface SmbHandlerDeps {
    registry: AgentTokenRegistry
    resolve: Resolve
    log: KeychainLog
    lookup?: LookupAll
    forward?: OpenAgentForward
    run?: RunSmbClient
}

export function createSmbHandler(deps: SmbHandlerDeps) {
    const lookup = deps.lookup ?? defaultLookup
    const doForward = deps.forward ?? openAgentForward
    const run = deps.run ?? runSmbClient
    const slots = new ConcurrencyLimit(MAX_CONCURRENT_SMB, 'transferencias')

    return async function handleSmb(request: Request): Promise<Response> {
        const started = Date.now()
        let agent_id: number | null = null
        let host: string | null = null
        let variants: string[] = []
        let release: (() => void) | null = null
        const cleanups: (() => void | Promise<void>)[] = []
        try {
            const caller = authenticate(request, deps.registry)
            agent_id = caller.agent_id
            release = slots.acquire(caller.agent_id)
            const req = parseSmbRequest(await readJsonObject(request, MAX_BODY_BYTES))
            const ref: CredentialRef = {
                agent_id: caller.agent_id,
                conversation_session_id: caller.session,
                credential: req.credential,
            }
            const [credHost, user, password, domain] = await Promise.all([
                lookupField(deps.resolve, ref, FIELD_LABELS.host),
                lookupField(deps.resolve, ref, FIELD_LABELS.user),
                lookupField(deps.resolve, ref, FIELD_LABELS.password),
                lookupField(deps.resolve, ref, DOMAIN_LABELS),
            ])
            const label = `«${req.credential}»`
            if (password.status === 'no_destination')
                throw noDestinationError(req.credential, req.host)
            if (password.status !== 'found')
                throw new KeychainError(
                    'KEYCHAIN_NO_FIELD',
                    `La credencial ${label} no tiene contraseña («password»).`
                )
            variants = collectVariants([password.value])
            if (user.status !== 'found')
                throw new KeychainError(
                    'KEYCHAIN_NO_FIELD',
                    `La credencial ${label} no tiene usuario («user» o «username»).`
                )

            // smbclient reads «user%password» in -U: a % would split the name.
            if (user.value.includes('%'))
                throw new KeychainError(
                    'KEYCHAIN_BAD_REQUEST',
                    `El usuario de ${label} lleva «%», que la carpeta compartida no admite.`
                )
            // The server: the credential's, or one in the body that is one of its destinations.
            const fromCred = credHost.status === 'found' ? normalizeHost(credHost.value) : null
            host = req.host ? normalizeHost(req.host) : fromCred
            if (!host)
                throw new KeychainError(
                    'KEYCHAIN_BAD_REQUEST',
                    `La credencial ${label} no dice a qué servidor va: pásalo con --host.`
                )
            assertDestination(req.credential, host, password.sites)

            // Where the connection goes.
            let address: string
            let port = SMB_PORT
            if (req.via) {
                assertVpnTarget(host)
                let forward: Awaited<ReturnType<OpenAgentForward>>
                try {
                    forward = await doForward({
                        agent_id: caller.agent_id,
                        session: caller.session,
                        token: request.headers.get('x-kj-token') ?? '',
                        host,
                        port: SMB_PORT,
                    })
                } catch {
                    throw new KeychainError(
                        'KEYCHAIN_TUNNEL_FAILED',
                        'No se ha podido preparar la salida por la VPN del agente ahora mismo.'
                    )
                }
                cleanups.push(forward.close)
                address = '127.0.0.1'
                port = forward.port
            } else {
                address = (await resolvePublicAddress(host, lookup)).address
            }

            const dir = await mkdtemp(join(tmpdir(), 'kj-smb-'))
            cleanups.push(() => rm(dir, { recursive: true, force: true }))
            const local = join(dir, 'file')
            // The root is read-only and smbclient keeps its state somewhere: here.
            const conf = join(dir, 'smb.conf')
            await writeFile(conf, smbConf(dir))
            if (req.action === 'put' && req.content) await writeFile(local, req.content)

            const args = smbClientArgs({
                host,
                address,
                port,
                share: req.share,
                user: user.value,
                domain: domain.status === 'found' ? domain.value : null,
                command: smbCommand(req, local),
                dir: req.action === 'ls' ? req.path : parentOf(req.path),
                conf,
            })
            const out = await run(args, { PASSWD: password.value }, TIMEOUT_MS)
            if (out.timedOut)
                throw new KeychainError(
                    'KEYCHAIN_SMB_UNREACHABLE',
                    `${host} no ha contestado a tiempo.`
                )
            const failure = smbFailure(out.stdout + '\n' + out.stderr)
            if (failure || out.code !== 0)
                throw (
                    failure ??
                    new KeychainError(
                        'KEYCHAIN_SMB_FAILED',
                        redactText(lastLine(out.stderr || out.stdout), variants) ||
                            'La carpeta compartida no ha aceptado la operación.'
                    )
                )

            let body: Record<string, unknown>
            if (req.action === 'ls') body = { ok: true, entries: parseListing(out.stdout) }
            else if (req.action === 'get') {
                const size = (await stat(local)).size
                if (size > MAX_SMB_FILE_BYTES)
                    throw new KeychainError(
                        'KEYCHAIN_RESPONSE_TOO_LARGE',
                        'El fichero pasa de 10 MB: bájalo por partes o compártelo con un enlace.'
                    )
                body = {
                    ok: true,
                    name: baseOf(req.path),
                    size,
                    content_base64: (await readFile(local)).toString('base64'),
                }
            } else body = { ok: true }
            deps.log('info', 'smb', {
                agent_id,
                host,
                action: req.action,
                ms: Date.now() - started,
            })
            return Response.json(req.action === 'get' ? body : redactJson(body, variants))
        } catch (err) {
            const error =
                err instanceof KeychainError
                    ? new KeychainError(err.code, redactText(err.message, variants))
                    : new KeychainError('KEYCHAIN_SMB_FAILED', 'La operación no ha salido bien.')
            deps.log('warn', 'smb failed', {
                agent_id,
                host,
                code: error.code,
                ms: Date.now() - started,
            })
            return errorResponse(error)
        } finally {
            release?.()
            for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {})
        }
    }
}

export function parseSmbRequest(raw: Record<string, unknown>): SmbRequest {
    const bad = (why: string) => new KeychainError('KEYCHAIN_BAD_REQUEST', why)
    const credential = credentialName(raw.credential)
    const action = raw.action
    if (action !== 'ls' && action !== 'get' && action !== 'put' && action !== 'mkdir')
        throw bad('La operación es ls, get, put o mkdir.')
    const share = raw.share
    if (typeof share !== 'string' || !/^[^\\/:*?"<>|;\p{Cc}]{1,80}$/u.test(share.trim()))
        throw bad('Falta la carpeta compartida (share), sin barras.')
    const path = cleanPath(raw.path)
    if ((action === 'get' || action === 'put' || action === 'mkdir') && !path)
        throw bad('Falta la ruta dentro de la carpeta compartida.')
    const host =
        raw.host === undefined || raw.host === null || raw.host === ''
            ? null
            : typeof raw.host === 'string' && raw.host.length <= 253 && !/[\s/\\@]/.test(raw.host)
              ? raw.host
              : (() => {
                    throw bad('El servidor no es válido.')
                })()
    const via =
        raw.via === undefined || raw.via === null || raw.via === ''
            ? null
            : raw.via === 'vpn'
              ? 'vpn'
              : (() => {
                    throw bad('via sólo admite «vpn»: la VPN del agente (Capacidades › Red).')
                })()
    let content: Buffer | null = null
    if (action === 'put') {
        if (typeof raw.content_base64 !== 'string') throw bad('Falta el fichero (content_base64).')
        content = Buffer.from(raw.content_base64, 'base64')
        if (content.length > MAX_SMB_FILE_BYTES)
            throw new KeychainError(
                'KEYCHAIN_REQUEST_TOO_LARGE',
                'El fichero pasa de 10 MB: comprímelo o pártelo.'
            )
    }
    return { credential, action, share: share.trim(), path, host, via, content }
}

/**
 * A path inside the share, as `a/b/c.txt`: no `..`, no quotes, no `;` (it
 * would end the smbclient command) and nothing that starts with `!` (a local
 * shell command in smbclient). Empty = the share's root.
 */
export function cleanPath(raw: unknown): string {
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string' || raw.length > 400)
        throw new KeychainError('KEYCHAIN_BAD_REQUEST', 'La ruta no es válida.')
    const parts = raw
        .split(/[\\/]+/)
        .map((p) => p.trim())
        .filter(Boolean)
    for (const p of parts)
        if (p === '..' || p === '.' || /[";!*?<>|\p{Cc}]/u.test(p))
            throw new KeychainError(
                'KEYCHAIN_BAD_REQUEST',
                'La ruta no puede llevar «..», comillas, «;», «!» ni comodines.'
            )
    return parts.join('/')
}

function parentOf(path: string): string {
    const i = path.lastIndexOf('/')
    return i < 0 ? '' : path.slice(0, i)
}

function baseOf(path: string): string {
    const i = path.lastIndexOf('/')
    return i < 0 ? path : path.slice(i + 1)
}

/** The one smbclient command, with the names quoted (cleanPath ruled out quotes). */
export function smbCommand(req: Pick<SmbRequest, 'action' | 'path'>, local: string): string {
    const name = baseOf(req.path)
    switch (req.action) {
        case 'ls':
            return 'ls'
        case 'get':
            return `get "${name}" "${local}"`
        case 'put':
            return `put "${local}" "${name}"`
        case 'mkdir':
            return `mkdir "${name}"`
    }
}

export function smbClientArgs(o: {
    host: string
    address: string
    port: number
    share: string
    user: string
    domain: string | null
    command: string
    dir: string
    conf: string
}): string[] {
    // The server's name for the share, its checked address to connect to.
    return [
        '-s',
        o.conf,
        `//${o.host}/${o.share}`,
        '-I',
        o.address,
        '-p',
        String(o.port),
        '-U',
        o.user,
        ...(o.domain ? ['-W', o.domain] : []),
        ...(o.dir ? ['-D', o.dir] : []),
        '-c',
        o.command,
    ]
}

/** A config of its own: everything smbclient writes, under the temporary folder. */
export function smbConf(dir: string): string {
    return [
        '[global]',
        'client min protocol = SMB2',
        `lock directory = ${dir}`,
        `state directory = ${dir}`,
        `cache directory = ${dir}`,
        `private dir = ${dir}`,
        `ncalrpc dir = ${dir}`,
        'log level = 0',
        '',
    ].join('\n')
}

function assertVpnTarget(host: string): void {
    if (isIP(host)) {
        if (isTailnetHost(host)) return
        if (isBlockedAddress(host))
            throw new KeychainError(
                'KEYCHAIN_PRIVATE_ADDRESS',
                `${host} apunta a una dirección local, de enlace o reservada y no se puede usar con credenciales.`
            )
        if (isPrivateLan(host)) return
    } else if (isTailnetHost(host)) return
    throw new KeychainError(
        'KEYCHAIN_NOT_TAILNET',
        `«${host.slice(0, 80)}» no es una dirección de la VPN. Por la VPN se llega a la IP de ` +
            'Tailscale (100.x.y.z), al nombre de la máquina en la tailnet o a la IP de una red ' +
            'privada que un subnet router de la tailnet anuncia (como 192.168.1.10).'
    )
}

/** smbclient's own status in words for the agent, or null. */
export function smbFailure(text: string): KeychainError | null {
    const status = /NT_STATUS_[A-Z_]+/.exec(text)?.[0]
    if (!status) {
        if (/Connection to .* failed|Error connecting|timed out/i.test(text))
            return new KeychainError(
                'KEYCHAIN_SMB_UNREACHABLE',
                'No se llega al servidor de la carpeta compartida.'
            )
        return null
    }
    switch (status) {
        case 'NT_STATUS_LOGON_FAILURE':
        case 'NT_STATUS_ACCOUNT_LOCKED_OUT':
        case 'NT_STATUS_ACCOUNT_DISABLED':
        case 'NT_STATUS_PASSWORD_EXPIRED':
            return new KeychainError(
                'KEYCHAIN_SMB_AUTH_FAILED',
                'El servidor no acepta el usuario y la contraseña de la credencial.'
            )
        case 'NT_STATUS_ACCESS_DENIED':
            return new KeychainError(
                'KEYCHAIN_SMB_FAILED',
                'El usuario de la credencial no tiene permiso para eso en esa carpeta.'
            )
        case 'NT_STATUS_BAD_NETWORK_NAME':
            return new KeychainError('KEYCHAIN_SMB_FAILED', 'Esa carpeta compartida no existe.')
        case 'NT_STATUS_OBJECT_NAME_NOT_FOUND':
        case 'NT_STATUS_OBJECT_PATH_NOT_FOUND':
        case 'NT_STATUS_NO_SUCH_FILE':
            return new KeychainError('KEYCHAIN_SMB_FAILED', 'Esa ruta no existe en la carpeta.')
        case 'NT_STATUS_OBJECT_NAME_COLLISION':
            return new KeychainError('KEYCHAIN_SMB_FAILED', 'Ya existe algo con ese nombre.')
        case 'NT_STATUS_CONNECTION_REFUSED':
        case 'NT_STATUS_HOST_UNREACHABLE':
        case 'NT_STATUS_IO_TIMEOUT':
        case 'NT_STATUS_NETWORK_UNREACHABLE':
            return new KeychainError(
                'KEYCHAIN_SMB_UNREACHABLE',
                'No se llega al servidor de la carpeta compartida.'
            )
        default:
            return new KeychainError('KEYCHAIN_SMB_FAILED', `La carpeta ha contestado ${status}.`)
    }
}

/** smbclient's `ls`: «  name   D   0  Mon Dec  1 10:00:00 2026». */
export function parseListing(
    text: string
): { name: string; dir: boolean; size: number; modified: string }[] {
    const out: { name: string; dir: boolean; size: number; modified: string }[] = []
    for (const line of text.split(/\r?\n/)) {
        const m = /^ {2}(.+?)\s+([A-Z]*)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d [\d:]{8} \d{4})$/.exec(line)
        const [, name = '', attrs = '', size = '0', modified = ''] = m ?? []
        if (!m || name === '.' || name === '..') continue
        out.push({ name, dir: attrs.includes('D'), size: Number(size), modified })
        if (out.length >= MAX_ENTRIES) break
    }
    return out
}

function lastLine(text: string): string {
    const lines = text.split(/\r?\n/).filter((l) => l.trim())
    return (lines[lines.length - 1] ?? '').slice(0, 300)
}

/** smbclient, without a shell; the password only in its environment (PASSWD). */
export const runSmbClient: RunSmbClient = (args, env, timeoutMs) =>
    new Promise((resolve) => {
        const child = spawn('smbclient', args, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), ...env },
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const cap = (s: string, c: Buffer) => (s.length > 256 * 1024 ? s : s + c.toString('utf8'))
        child.stdout?.on('data', (c: Buffer) => {
            stdout = cap(stdout, c)
        })
        child.stderr?.on('data', (c: Buffer) => {
            stderr = cap(stderr, c)
        })
        const timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
        }, timeoutMs)
        child.on('error', () => {
            clearTimeout(timer)
            resolve({ code: null, stdout, stderr: 'smbclient no está disponible', timedOut })
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            resolve({ code, stdout, stderr, timedOut })
        })
    })
