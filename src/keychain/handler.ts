/**
 * The agent-facing endpoint, `/r` (credenciales-por-referencia.md §7).
 *
 * The launcher forwards the conversation's request with its original method,
 * headers and body, plus `X-Kj-Token` (the agent), `X-Kj-Session` (the
 * conversation) and `X-Kj-Target` (the absolute https URL). kj-keychain puts
 * the credential values in its headers (and in a login body, body.ts), sends
 * the request to the destination, and returns the answer with every value
 * used hidden.
 */

import { isIP } from 'node:net'

import { isBlockedAddress, isPrivateLan } from './addresses'
import { bodyReferences, fillBody } from './body'
import { isTailnetHost, sameIp } from './connect-target'
import type { KeychainSite } from './control-protocol'
import { lookupField } from './credential-fields'
import { KeychainError, errorResponse } from './errors'
import {
    GOOGLE_GRANT_LABELS,
    GoogleTokenMinter,
    googleAllowed,
    googleGrant,
    isGoogleApiHost,
    parseServiceAccount,
} from './google-service-account'
import type { KeychainLog } from './log'
import { type LookupAll, defaultLookup, resolvePublicAddress } from './public-address'
import {
    type CredentialReference,
    NO_REFERENCE_HEADERS,
    authHeaderValue,
    extractReferences,
    forwardableHeader,
    headerText,
    mentionsReference,
} from './references'
import { collectVariants, redactBytes, redactText } from './redact'
import type { AgentTokenRegistry } from './registry'
import type { Resolve } from './resolver'
import { describeSites, hostMatchesAnySite, normalizeHost } from './sites'
import { type TailnetLease, TailnetError, type TailnetPool } from './tailnet'
import { type OpenForward, openForward } from './tailnet-forward'
import { ipInRoutes } from './tailnet-routes'

export const AGENT_PATH = '/r'
export const MAX_BODY_BYTES = 32 * 1024 * 1024

const TOKEN_HEADER = 'x-kj-token'
const SESSION_HEADER = 'x-kj-session'
const TARGET_HEADER = 'x-kj-target'
/** The VPN credential the request goes through (credenciales-por-referencia.md, «vía VPN»). */
const VIA_HEADER = 'x-kj-via'

/** Never forwarded to the destination (besides every `X-Kj-*`). */
const HOP_BY_HOP = new Set([
    'host',
    'connection',
    'keep-alive',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-length',
    // fetch negotiates (and undoes) the encoding itself.
    'accept-encoding',
])

/** Never copied back from the destination. */
const RESPONSE_DROP = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-length',
    'content-encoding',
])

export type { LookupAll }
export type Fetcher = (url: string, init: BunFetchRequestInit) => Promise<Response>

export interface KeychainHandlerDeps {
    registry: AgentTokenRegistry
    resolve: Resolve
    log: KeychainLog
    fetch?: Fetcher
    lookup?: LookupAll
    google?: GoogleTokenMinter
    /** The tailnet nodes, for requests that go through a VPN (`X-Kj-Via`). */
    tailnet?: Pick<TailnetPool, 'acquire'>
    forward?: OpenForward
}

export function createKeychainHandler(deps: KeychainHandlerDeps) {
    const doFetch: Fetcher = deps.fetch ?? ((url, init) => fetch(url, init))
    const lookup = deps.lookup ?? defaultLookup
    const google = deps.google ?? new GoogleTokenMinter(doFetch)
    const doForward: OpenForward = deps.forward ?? openForward

    return async function handle(request: Request): Promise<Response> {
        const started = Date.now()
        let agent_id: number | null = null
        let host: string | null = null
        const cleanups: (() => void)[] = []
        try {
            const response = await proxy(request, {
                onAgent: (id) => {
                    agent_id = id
                },
                onHost: (h) => {
                    host = h
                },
                onCleanup: (fn) => {
                    cleanups.push(fn)
                },
            })
            deps.log('info', 'request', {
                agent_id,
                host,
                status: response.status,
                ms: Date.now() - started,
            })
            return response
        } catch (error) {
            if (error instanceof KeychainError) {
                deps.log('warn', 'request refused', {
                    agent_id,
                    host,
                    code: error.code,
                    status: error.status,
                })
                return errorResponse(error)
            }
            deps.log('error', 'request failed', { agent_id, host })
            return errorResponse(
                new KeychainError(
                    'KEYCHAIN_UPSTREAM_FAILED',
                    'No se ha podido completar la petición con la credencial.'
                )
            )
        } finally {
            // The answer is already read in full: the tunnel can go.
            for (const fn of cleanups) {
                try {
                    fn()
                } catch {}
            }
        }
    }

    async function proxy(
        request: Request,
        report: {
            onAgent: (id: number) => void
            onHost: (host: string) => void
            onCleanup: (fn: () => void) => void
        }
    ): Promise<Response> {
        const path = new URL(request.url).pathname
        if (path !== AGENT_PATH) {
            throw new KeychainError('KEYCHAIN_BAD_REQUEST', 'Ruta desconocida.', 404)
        }

        // 1. Who is calling.
        const agent_id = deps.registry.agentFor(request.headers.get(TOKEN_HEADER))
        if (agent_id === null) {
            throw new KeychainError(
                'KEYCHAIN_UNAUTHORIZED',
                'Petición sin un token de agente válido.'
            )
        }
        report.onAgent(agent_id)
        const session = request.headers.get(SESSION_HEADER)?.trim()
        if (!session) {
            throw new KeychainError('KEYCHAIN_BAD_REQUEST', 'Falta la sesión de la conversación.')
        }

        // 2. Where to.
        const rawTarget = request.headers.get(TARGET_HEADER) ?? ''
        let target: URL
        try {
            target = new URL(rawTarget)
        } catch {
            throw new KeychainError(
                'KEYCHAIN_BAD_REQUEST',
                'La dirección de destino no es una URL completa (https://…).'
            )
        }
        report.onHost(target.hostname)
        // http is decided below, once the address is known: only a private one.
        if (target.protocol !== 'https:' && target.protocol !== 'http:') {
            throw notHttps()
        }
        if (target.username || target.password) {
            throw new KeychainError(
                'KEYCHAIN_BAD_REQUEST',
                'La dirección de destino no puede llevar usuario ni contraseña.'
            )
        }

        // 3. The body, capped, so it can be searched for references.
        const body = await readRequestBody(request)

        // 4. References: in any header except those that steer the request, and
        // in the body only as a login or token field (body.ts).
        const outside = (where: string) =>
            new KeychainError(
                'KEYCHAIN_REF_OUTSIDE_HEADER',
                `Hay una referencia a una credencial en ${where}. Las credenciales se usan ` +
                    'en una cabecera (Authorization, X-API-Key o la que pida el servicio) o como ' +
                    'contraseña o token de un login en el cuerpo, nunca en la URL ni en ' +
                    'cabeceras como Host o Content-Type. ' +
                    'La petición no ha salido.'
            )
        if (mentionsReference(rawTarget)) throw outside('la URL')
        const inBody = bodyReferences(request.headers.get('content-type'), body)

        const forward = new Headers()
        const refs = new Map<string, CredentialReference>()
        const withRefs: [string, string][] = []
        const connectionTokens = new Set(
            (request.headers.get('connection') ?? '')
                .split(',')
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean)
        )
        for (const [name, received] of request.headers) {
            // Twice: the agent's gateway is a Bun hop too (references.ts, headerText).
            const value = headerText(received, 2)
            const lower = name.toLowerCase()
            if (lower.startsWith('x-kj-')) continue
            const allowed = !NO_REFERENCE_HEADERS.has(lower) && !connectionTokens.has(lower)
            if (mentionsReference(value)) {
                if (!allowed) throw outside(`la cabecera ${name}`)
                const found = extractReferences(value)
                if (!found) {
                    throw new KeychainError(
                        'KEYCHAIN_BAD_REFERENCE',
                        `La referencia de la cabecera ${name} no se entiende. El formato es ` +
                            '{{kj:<credencial>.<campo>}}, por ejemplo {{kj:Stripe.api_key}}.'
                    )
                }
                for (const ref of found) refs.set(ref.raw, ref)
                withRefs.push([name, value])
                continue
            }
            if (HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) continue
            forward.append(name, forwardableHeader(received, value))
        }
        for (const ref of inBody?.refs ?? []) refs.set(ref.raw, ref)
        if (refs.size === 0) {
            throw new KeychainError(
                'KEYCHAIN_NO_REFERENCE',
                'La petición no usa ninguna credencial. Por aquí sólo pasan peticiones con ' +
                    'una referencia {{kj:<credencial>.<campo>}} en una cabecera o en el ' +
                    'campo de contraseña o token de un login.'
            )
        }

        // 5. The destination must be public — or, through a VPN the caller names,
        // a machine of its tailnet or a private network behind one of its subnet routers.
        const hostname = normalizeHost(target.hostname)
        const via = request.headers.get(VIA_HEADER)?.trim() ?? ''
        let viaError: () => string | null = () => null
        let pinned: PinnedDestination | null = null
        // Through a VPN, the local port to the tunnel is opened only once every
        // credential has said this host is one of its destinations (step 7).
        let openVia:
            | (() => Promise<{ pinned: PinnedDestination; lastError: () => string | null }>)
            | null = null
        if (via) {
            openVia = await viaDestination({
                agent_id,
                session,
                via,
                target,
                hostname,
                onCleanup: report.onCleanup,
            })
        } else {
            pinned = await checkDestination(hostname)
            if (target.protocol === 'http:' && !pinned.lan) throw notHttps()
        }

        // 6. Resolve every reference used.
        const resolved = new Map<string, { value: string; sites: KeychainSite[] }>()
        const byKey = new Map<string, Promise<Awaited<ReturnType<Resolve>>>>()
        for (const ref of refs.values()) {
            const key = JSON.stringify([ref.credential, ref.field])
            if (!byKey.has(key)) {
                byKey.set(
                    key,
                    deps.resolve({
                        agent_id,
                        conversation_session_id: session,
                        credential: ref.credential,
                        field: ref.field,
                        host: hostname,
                    })
                )
            }
        }
        for (const ref of refs.values()) {
            const ack = await byKey.get(JSON.stringify([ref.credential, ref.field]))
            if (!ack) continue
            if (!ack.ok) throw new KeychainError(ack.code, ack.message)
            resolved.set(ref.raw, { value: ack.value, sites: ack.sites })
        }

        // 7. The host must be a destination of EVERY credential used.
        for (const ref of refs.values()) {
            const entry = resolved.get(ref.raw)
            if (!entry) continue
            const label = `«${ref.credential}»`
            if (!entry.sites.length) {
                throw new KeychainError(
                    'KEYCHAIN_NO_DESTINATION',
                    `La credencial ${label} no tiene ningún destino configurado, así que no se ` +
                        'puede usar desde aquí. Pide al operador que le añada el sitio donde se usa.'
                )
            }
            if (!hostMatchesAnySite(hostname, entry.sites)) {
                throw new KeychainError(
                    'KEYCHAIN_WRONG_SITE',
                    `La credencial ${label} sólo se puede usar en ${describeSites(entry.sites)}, ` +
                        `no en ${hostname}. La petición no ha salido. Si ese sitio también es ` +
                        'suyo, pide al operador que lo añada a los destinos de la credencial.'
                )
            }
        }

        if (openVia) {
            const routed = await openVia()
            pinned = routed.pinned
            viaError = routed.lastError
        }
        if (!pinned) {
            throw new KeychainError(
                'KEYCHAIN_TUNNEL_FAILED',
                'No se ha podido preparar la salida de la petición.'
            )
        }
        const destination: PinnedDestination = pinned

        // 8. Substitute and call, without following redirects. A Google service
        // account key is never sent: it becomes an access token here.
        const values = new Map<string, string>()
        const hidden: string[] = []
        for (const [raw, entry] of resolved) {
            const account = parseServiceAccount(entry.value)
            if (!account) {
                values.set(raw, entry.value)
                continue
            }
            hidden.push(entry.value, account.private_key)
            if (!isGoogleApiHost(hostname)) {
                throw new KeychainError(
                    'KEYCHAIN_WRONG_SITE',
                    'Una cuenta de servicio de Google sólo se usa contra las API de Google ' +
                        `(*.googleapis.com), no en ${hostname}. La petición no ha salido.`
                )
            }
            const credential = [...refs.values()].find((r) => r.raw === raw)?.credential ?? ''
            const ref = { agent_id, conversation_session_id: session, credential }
            const [scopes, subjects] = await Promise.all([
                lookupField(deps.resolve, ref, GOOGLE_GRANT_LABELS.scopes),
                lookupField(deps.resolve, ref, GOOGLE_GRANT_LABELS.subjects),
            ])
            const allowed = googleAllowed(
                scopes.status === 'found' ? scopes.value : null,
                subjects.status === 'found' ? subjects.value : null
            )
            const token = await google.token(account, googleGrant(request.headers, allowed))
            values.set(raw, token)
        }
        const basicPairs: string[] = []
        try {
            for (const [name, value] of withRefs) {
                const header = authHeaderValue(name, value, values)
                if (header.plain) basicPairs.push(header.plain)
                forward.append(name, header.value)
            }
        } catch {
            throw new KeychainError(
                'KEYCHAIN_BAD_REFERENCE',
                'El valor de la credencial lleva caracteres que no caben en una cabecera HTTP ' +
                    '(por ejemplo, saltos de línea o ciertos caracteres Unicode). Si el servicio ' +
                    'admite Basic con usuario y contraseña, usa ' +
                    '"Basic usuario:{{kj:<credencial>.<campo>}}" para que se codifique. La ' +
                    'petición no ha salido. Si no, díselo al operador.'
            )
        }
        const outgoing = inBody ? fillBody(inBody, values) : body
        const variants = collectVariants([...values.values(), ...basicPairs, ...hidden])

        let upstream: Response
        try {
            upstream = await doFetch(destination.url(target), {
                method: request.method,
                headers: destination.headers(forward, target),
                body: outgoing ?? undefined,
                redirect: 'manual',
                decompress: true,
                ...tlsOptions(destination, target),
            })
        } catch (error) {
            const detail = error instanceof Error ? redactText(error.message, variants) : ''
            const tunnel = viaError()
            throw new KeychainError(
                'KEYCHAIN_UPSTREAM_FAILED',
                tunnel ?? `No se ha podido conectar con ${hostname}${detail ? ` (${detail})` : ''}.`
            )
        }

        // 9. The answer, capped and with every value hidden.
        return buildResponse(request.method, upstream, variants)
    }

    /**
     * The request goes through a VPN credential of the caller (`X-Kj-Via`).
     * What may be reached is the rule of `/connect` (connect-handler.ts) plus the
     * networks behind its subnet routers: an address of the tailnet, or a
     * private-network IP that falls inside a route a peer announces
     * (tailnet-routes.ts). Everything else — a name that is not a MagicDNS one, a
     * public address, a blocked range — is refused before a socket is opened, so
     * tailscaled's SOCKS5 never gets to dial it from this container's network.
     */
    async function viaDestination(input: {
        agent_id: number
        session: string
        via: string
        target: URL
        hostname: string
        onCleanup: (fn: () => void) => void
    }): Promise<() => Promise<{ pinned: PinnedDestination; lastError: () => string | null }>> {
        const { via, target, hostname } = input
        if (!deps.tailnet) {
            throw new KeychainError(
                'KEYCHAIN_TUNNEL_FAILED',
                'Este servidor no puede salir por una VPN ahora mismo.'
            )
        }
        const literal = isIP(hostname) !== 0
        if (!literal && !isTailnetHost(hostname)) {
            throw new KeychainError(
                'KEYCHAIN_NOT_TAILNET',
                `«${hostname.slice(0, 80)}» no es una dirección de la VPN. Por la VPN se llega a la IP ` +
                    'de Tailscale (100.x.y.z), al nombre de la máquina en la tailnet o a la IP de una ' +
                    'red privada que un subnet router de la tailnet anuncia (como 192.168.1.1).'
            )
        }
        if (literal && !isTailnetHost(hostname) && !isPrivateLan(hostname)) {
            throw new KeychainError(
                'KEYCHAIN_NOT_TAILNET',
                `${hostname} no es una dirección de la VPN ni de una red privada, así que no se ` +
                    'llega a ella por la VPN.'
            )
        }
        const ack = await deps.resolve({
            agent_id: input.agent_id,
            conversation_session_id: input.session,
            credential: via,
            field: 'auth_key',
        })
        if (!ack.ok) throw new KeychainError(ack.code, ack.message)
        if (!ack.value.startsWith('tskey-')) {
            throw new KeychainError(
                'KEYCHAIN_NOT_VPN_KEY',
                `«${via}» no lleva una auth key de Tailscale (tskey-…) en «auth_key».`
            )
        }
        // A VPN is for reaching its network: with no destinations, all of it; with
        // some, only those.
        if (ack.sites.length && !hostMatchesAnySite(hostname, ack.sites)) {
            throw new KeychainError(
                'KEYCHAIN_WRONG_SITE',
                `Por la VPN «${via}» sólo se llega a ${describeSites(ack.sites)}, no a ${hostname}. ` +
                    'Si esa máquina también es suya, pide al operador que la añada a los destinos.'
            )
        }
        let lease: TailnetLease
        try {
            lease = await deps.tailnet.acquire(ack.value)
        } catch (error) {
            throw new KeychainError(
                'KEYCHAIN_TUNNEL_FAILED',
                error instanceof TailnetError
                    ? error.message
                    : 'No se ha podido levantar la VPN ahora mismo. Vuelve a intentarlo.'
            )
        }
        input.onCleanup(lease.release)

        // A name goes to the peer's tailnet IP, never to tailscaled's own resolver
        // (it falls back to the system DNS and the host network).
        const ip = literal ? hostname : await lease.resolve(hostname)
        if (!ip) {
            throw new KeychainError(
                'KEYCHAIN_NOT_TAILNET',
                `No hay ninguna máquina «${hostname}» en la VPN «${via}». Usa su IP de Tailscale ` +
                    '(100.x.y.z) o el nombre con el que aparece en la tailnet.'
            )
        }
        if (lease.self_ips.some((own) => sameIp(own, ip))) {
            throw new KeychainError(
                'KEYCHAIN_NOT_TAILNET',
                `«${hostname}» es el propio Kujira dentro de la VPN, no una máquina de la tailnet.`
            )
        }
        if (!isTailnetHost(ip)) {
            // Behind a subnet router: loopback, link-local, metadata and the host's own
            // networks stay closed even if a route covers them.
            if (isBlockedAddress(ip)) {
                throw new KeychainError(
                    'KEYCHAIN_PRIVATE_ADDRESS',
                    `${hostname} apunta a una dirección local, de enlace o reservada (loopback, ` +
                        'metadatos de la nube…) y no se puede usar con credenciales.'
                )
            }
            if (!ipInRoutes(ip, await lease.routes())) {
                throw new KeychainError(
                    'KEYCHAIN_NOT_TAILNET',
                    `Ninguna máquina de la VPN «${via}» anuncia una ruta hacia ${ip}. Para llegar a una ` +
                        'red detrás de la tailnet, su subnet router tiene que anunciarla y estar aprobada ' +
                        'en la consola de Tailscale.'
                )
            }
        }
        const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80)
        return async () => {
            let forward: Awaited<ReturnType<OpenForward>>
            try {
                forward = await doForward(lease.socks_port, ip, port)
            } catch {
                throw new KeychainError(
                    'KEYCHAIN_TUNNEL_FAILED',
                    'No se ha podido preparar la salida por la VPN ahora mismo.'
                )
            }
            input.onCleanup(forward.close)
            return {
                lastError: forward.lastError,
                pinned: {
                    url: (t) => {
                        const local = new URL(t.toString())
                        local.hostname = '127.0.0.1'
                        local.port = String(forward.port)
                        return local.toString()
                    },
                    headers: (forwarded, t) => {
                        const headers = new Headers(forwarded)
                        headers.set('Host', t.host)
                        return headers
                    },
                    serverName: literal ? null : hostname,
                    // Through the tunnel the traffic is already encrypted and the destination
                    // was declared by the credential's owner: a router's own certificate and
                    // plain http are fine, as on the customer's own network.
                    lan: true,
                },
            }
        }
    }

    async function checkDestination(hostname: string): Promise<PinnedDestination> {
        const checked = await resolvePublicAddress(hostname, lookup)
        if (checked.literal) return literalDestination(checked.lan)
        return pinnedDestination(hostname, checked.address, checked.family, checked.lan)
    }
}

interface PinnedDestination {
    url(target: URL): string
    headers(forward: Headers, target: URL): Headers
    serverName: string | null
    /** On the customer's own network: http and an unverified certificate are accepted. */
    lan: boolean
}

function notHttps(): KeychainError {
    return new KeychainError(
        'KEYCHAIN_NOT_HTTPS',
        'Las credenciales sólo se usan por https, salvo hacia un equipo de tu red privada. ' +
            'Cambia la dirección a https://.'
    )
}

/**
 * TLS for the call. Towards the internet the certificate is always verified
 * against the name. On the customer's own network it is not: a router, a NAS or
 * a dev server rarely has one a CA signed, and what the credential is protected
 * from there is the destination list, not the certificate.
 */
function tlsOptions(pinned: PinnedDestination, target: URL) {
    if (target.protocol !== 'https:') return {}
    if (pinned.lan) {
        return {
            tls: {
                ...(pinned.serverName ? { serverName: pinned.serverName } : {}),
                rejectUnauthorized: false,
            },
        }
    }
    return pinned.serverName ? { tls: { serverName: pinned.serverName } } : {}
}

function literalDestination(lan: boolean): PinnedDestination {
    return {
        url: (target) => target.toString(),
        headers: (forward) => forward,
        serverName: null,
        lan,
    }
}

/**
 * Connect to the address that was checked, not to whatever the name resolves
 * to a moment later (DNS rebinding). The URL carries the IP; `Host` carries
 * the name; `tls.serverName` makes Bun send the right SNI AND verify the
 * certificate against the name.
 *
 * Checked by hand against Bun 1.3.14 (not in the tests, which never open a
 * socket): with `serverName` set to the real host the certificate is verified
 * against it (a wrong `serverName` fails with ERR_TLS_CERT_ALTNAME_INVALID,
 * also after a previous good connection to the same IP), and the default is
 * the URL's IP, which fails too. `tls.checkServerIdentity` is NOT usable for
 * this: Bun 1.3.14 ignores an Error it returns. If a Bun upgrade changes how
 * `serverName` is honoured, the failure mode is a TLS error, not a silent
 * downgrade.
 */
function pinnedDestination(
    hostname: string,
    address: string,
    family: number,
    lan: boolean
): PinnedDestination {
    const ipHost = family === 6 ? `[${address}]` : address
    return {
        url: (target) => {
            const pinned = new URL(target.toString())
            pinned.hostname = ipHost
            return pinned.toString()
        },
        headers: (forward, target) => {
            const headers = new Headers(forward)
            headers.set('Host', target.port ? `${hostname}:${target.port}` : hostname)
            return headers
        },
        serverName: hostname,
        lan,
    }
}

async function readRequestBody(request: Request): Promise<Uint8Array | null> {
    if (!request.body) return null
    const declared = Number(request.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw requestTooLarge()
    const bytes = await readCapped(request.body, MAX_BODY_BYTES)
    if (bytes === null) throw requestTooLarge()
    return bytes
}

function requestTooLarge(): KeychainError {
    return new KeychainError(
        'KEYCHAIN_REQUEST_TOO_LARGE',
        'El cuerpo de la petición pasa de 32 MiB, el máximo que admite el uso de credenciales.'
    )
}

/** Reads a stream up to `max` bytes; null if it is longer (the stream is cancelled). */
export async function readCapped(
    stream: ReadableStream<Uint8Array>,
    max: number
): Promise<Uint8Array | null> {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > max) {
            await reader.cancel().catch(() => {})
            return null
        }
        chunks.push(value)
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
    }
    return out
}

async function buildResponse(
    method: string,
    upstream: Response,
    variants: string[]
): Promise<Response> {
    const tooLarge = () =>
        new KeychainError(
            'KEYCHAIN_RESPONSE_TOO_LARGE',
            'La respuesta del destino pasa de 32 MiB y no se puede revisar para ocultar la ' +
                'credencial, así que no se devuelve.'
        )
    const noBody = method === 'HEAD' || [101, 204, 205, 304].includes(upstream.status)
    let body: Uint8Array | null = null
    if (!noBody && upstream.body) {
        // fetch already undid any content-encoding, so content-length (the
        // compressed size) only rules out what is too large even compressed.
        const declared = Number(upstream.headers.get('content-length') ?? '')
        if (!upstream.headers.get('content-encoding') && declared > MAX_BODY_BYTES) {
            await upstream.body.cancel().catch(() => {})
            throw tooLarge()
        }
        body = await readCapped(upstream.body, MAX_BODY_BYTES)
        if (body === null) throw tooLarge()
        body = redactBytes(body, variants)
    } else if (upstream.body) {
        await upstream.body.cancel().catch(() => {})
    }

    const headers = new Headers()
    for (const [name, value] of upstream.headers) {
        const lower = name.toLowerCase()
        if (RESPONSE_DROP.has(lower) || lower === 'set-cookie') continue
        headers.append(name, redactText(forwardableHeader(value, headerText(value)), variants))
    }
    for (const cookie of upstream.headers.getSetCookie()) {
        headers.append('set-cookie', redactText(cookie, variants))
    }
    if (body) headers.set('content-length', String(body.byteLength))

    return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
    })
}
