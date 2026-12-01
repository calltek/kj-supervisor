import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { setClosedNets } from './addresses'
import type { KeychainResolveAck } from './control-protocol'
import { type Fetcher, createKeychainHandler } from './handler'
import { silentLog } from './log'
import { AgentTokenRegistry } from './registry'
import type { ResolveRequest } from './resolver'
import type { TailnetLease } from './tailnet'
import type { Forward, OpenForward } from './tailnet-forward'

const KEY = 'unifi_api_key_9f8e7d6c'
const TOKEN = 'agent-token-42'
const VPN = 'Austral VPN'
const ROUTER = 'Unifi - Austral'

interface Call {
    url: string
    init: BunFetchRequestInit
}

function setup(
    opts: {
        routes?: string[]
        vpnSites?: { host: string; subdomains: boolean }[]
        vpnValue?: string
        peers?: Record<string, string>
    } = {}
) {
    const registry = new AgentTokenRegistry()
    registry.set(42, TOKEN)
    const calls: Call[] = []
    const events = {
        acquired: 0,
        released: 0,
        forwards: [] as [number, string, number][],
        closed: 0,
        routes: 0,
    }
    const resolve = async (request: ResolveRequest): Promise<KeychainResolveAck> => {
        if (request.credential === VPN) {
            return {
                ok: true,
                value: opts.vpnValue ?? 'tskey-auth-prueba',
                sites: opts.vpnSites ?? [],
            }
        }
        return {
            ok: true,
            value: KEY,
            sites: [
                { host: '192.168.1.1', subdomains: false },
                { host: 'udm', subdomains: false },
            ],
        }
    }
    const lease: TailnetLease = {
        socks_port: 1055,
        self_ips: ['100.64.0.1'],
        resolve: async (name) => opts.peers?.[name] ?? null,
        routes: async () => {
            events.routes += 1
            return opts.routes ?? ['192.168.1.0/24']
        },
        release: () => {
            events.released += 1
        },
    }
    const forward: OpenForward = async (_socks, host, port) => {
        events.forwards.push([_socks, host, port])
        const f: Forward = {
            port: 5555,
            lastError: () => null,
            close: () => {
                events.closed += 1
            },
        }
        return f
    }
    const fetch: Fetcher = async (url, init) => {
        calls.push({ url, init })
        return new Response('ok')
    }
    const handle = createKeychainHandler({
        registry,
        resolve,
        log: silentLog,
        fetch,
        tailnet: {
            acquire: async () => {
                events.acquired += 1
                return lease
            },
        },
        forward,
    })
    return { handle, calls, events }
}

function req(target: string, headers: Record<string, string> = {}) {
    return new Request('http://keychain:9890/r', {
        method: 'GET',
        headers: {
            'X-Kj-Token': TOKEN,
            'X-Kj-Session': 'sess-1',
            'X-Kj-Target': target,
            'X-Kj-Via': VPN,
            'X-Api-Key': `{{kj:${ROUTER}.api_key}}`,
            ...headers,
        },
    })
}

async function code(response: Response) {
    const body = (await response.json()) as { error: { code: string } }
    return body.error.code
}

describe('a request through a VPN', () => {
    // The host's own Docker network, as the supervisor tells it: closed whatever a route says.
    beforeAll(() => setClosedNets(['172.17.0.0/16']))
    afterAll(() => setClosedNets(null))

    test('a private IP inside an announced route goes out through the tunnel, key in place', async () => {
        const { handle, calls, events } = setup()
        const response = await handle(req('http://192.168.1.1/proxy/network/integration/v1/sites'))
        expect(response.status).toBe(200)
        expect(events.forwards).toEqual([[1055, '192.168.1.1', 80]])
        expect(calls).toHaveLength(1)
        const call = calls[0] as Call
        expect(call.url).toBe('http://127.0.0.1:5555/proxy/network/integration/v1/sites')
        const headers = new Headers(call.init.headers)
        expect(headers.get('host')).toBe('192.168.1.1')
        expect(headers.get('x-api-key')).toBe(KEY)
        expect(headers.get('x-kj-via')).toBeNull()
        // The tunnel and the lease are given back once the answer is built.
        expect(events.closed).toBe(1)
        expect(events.released).toBe(1)
    })

    test('https to the router accepts its own certificate, and still sends the right Host', async () => {
        const { handle, calls, events } = setup()
        const response = await handle(req('https://192.168.1.1:8443/proxy/network/x'))
        expect(response.status).toBe(200)
        expect(events.forwards).toEqual([[1055, '192.168.1.1', 8443]])
        const call = calls[0] as Call
        expect(call.url).toBe('https://127.0.0.1:5555/proxy/network/x')
        expect(new Headers(call.init.headers).get('host')).toBe('192.168.1.1:8443')
        expect(
            (call.init as { tls?: { rejectUnauthorized?: boolean } }).tls?.rejectUnauthorized
        ).toBe(false)
    })

    test('a private IP no peer announces a route to is never dialed', async () => {
        const { handle, calls, events } = setup({ routes: ['10.5.0.0/16'] })
        const response = await handle(req('http://192.168.1.1/'))
        expect(await code(response)).toBe('KEYCHAIN_NOT_TAILNET')
        expect(events.forwards).toHaveLength(0)
        expect(calls).toHaveLength(0)
        expect(events.released).toBe(1)
    })

    test('with no routes announced at all, a LAN is not reachable either', async () => {
        const { handle, events } = setup({ routes: [] })
        expect(await code(await handle(req('http://192.168.1.1/')))).toBe('KEYCHAIN_NOT_TAILNET')
        expect(events.forwards).toHaveLength(0)
    })

    test('a tailnet node needs no route', async () => {
        const { handle, events } = setup({ routes: [] })
        const response = await handle(req('http://100.64.0.7:8080/status', {}))
        // Not a destination of the router credential: nothing is opened for it.
        expect(response.status).toBe(403)
        expect(events.forwards).toHaveLength(0)
        const ok = setup({ routes: [], peers: { udm: '100.64.0.7' } })
        const done = await ok.handle(req('http://udm:8080/status'))
        expect(done.status).toBe(200)
        expect(ok.events.forwards).toEqual([[1055, '100.64.0.7', 8080]])
        expect(ok.events.routes).toBe(0)
    })

    test('a public address or a plain DNS name is refused before the VPN is even started', async () => {
        const { handle, events } = setup()
        for (const target of [
            'http://93.184.216.34/',
            'https://example.com/',
            'http://169.254.169.254/',
        ]) {
            const response = await handle(req(target))
            expect(await code(response)).toBe('KEYCHAIN_NOT_TAILNET')
        }
        expect(events.acquired).toBe(0)
        expect(events.forwards).toHaveLength(0)
    })

    test('the node itself is not a destination', async () => {
        const { handle, events } = setup()
        const response = await handle(req('http://100.64.0.1/'))
        expect(await code(response)).toBe('KEYCHAIN_NOT_TAILNET')
        expect(events.forwards).toHaveLength(0)
    })

    test('a VPN credential without a Tailscale key is refused', async () => {
        const { handle, events } = setup({ vpnValue: 'sk_not_a_tskey' })
        expect(await code(await handle(req('http://192.168.1.1/')))).toBe('KEYCHAIN_NOT_VPN_KEY')
        expect(events.acquired).toBe(0)
    })

    test('the VPN credential’s own destinations still bind', async () => {
        const { handle, events } = setup({ vpnSites: [{ host: '10.1.1.1', subdomains: false }] })
        expect(await code(await handle(req('http://192.168.1.1/')))).toBe('KEYCHAIN_WRONG_SITE')
        expect(events.acquired).toBe(0)
    })

    test('the destination still has to be one of the API credential’s', async () => {
        const { handle, calls, events } = setup({ routes: ['10.30.0.0/16'] })
        const response = await handle(req('http://10.30.0.9/'))
        expect(await code(response)).toBe('KEYCHAIN_WRONG_SITE')
        // The VPN node was needed to check it, but no local port was opened, nothing was
        // sent, and the node was given back.
        expect(events.forwards).toHaveLength(0)
        expect(calls).toHaveLength(0)
        expect(events.released).toBe(1)
    })

    test('the host’s own networks stay closed even when a peer announces a route over them', async () => {
        const { handle, events } = setup({ routes: ['172.17.0.0/16'] })
        const response = await handle(req('http://172.17.0.5/'))
        expect(await code(response)).toBe('KEYCHAIN_PRIVATE_ADDRESS')
        expect(events.forwards).toHaveLength(0)
    })
})
