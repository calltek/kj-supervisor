import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { setClosedNets } from './addresses'
import type { AgentDialTarget, AgentForward, OpenAgentForward } from './agent-forward'
import type { KeychainResolveAck } from './control-protocol'
import { type Fetcher, createKeychainHandler } from './handler'
import { silentLog } from './log'
import { AgentTokenRegistry } from './registry'
import type { ResolveRequest } from './resolver'

const KEY = 'unifi_api_key_9f8e7d6c'
const TOKEN = 'agent-token-42'
const ROUTER = 'Unifi - Austral'

interface Call {
    url: string
    init: BunFetchRequestInit
}

function setup(opts: { dialError?: string } = {}) {
    const registry = new AgentTokenRegistry()
    registry.set(42, TOKEN)
    const calls: Call[] = []
    const events = { dials: [] as AgentDialTarget[], closed: 0 }
    const resolve = async (_request: ResolveRequest): Promise<KeychainResolveAck> => ({
        ok: true,
        value: KEY,
        sites: [
            { host: '192.168.1.1', subdomains: false },
            { host: 'udm', subdomains: false },
            { host: '100.64.0.7', subdomains: false },
        ],
    })
    const forward: OpenAgentForward = async (target) => {
        events.dials.push(target)
        const f: AgentForward = {
            port: 5555,
            lastError: () => opts.dialError ?? null,
            close: () => {
                events.closed += 1
            },
        }
        return f
    }
    const fetch: Fetcher = async (url, init) => {
        calls.push({ url, init })
        if (opts.dialError) throw new Error('connection closed')
        return new Response('ok')
    }
    const handle = createKeychainHandler({ registry, resolve, log: silentLog, fetch, forward })
    return { handle, calls, events }
}

function req(target: string, headers: Record<string, string> = {}) {
    return new Request('http://keychain:9890/r', {
        method: 'GET',
        headers: {
            'X-Kj-Token': TOKEN,
            'X-Kj-Session': 'sess-1',
            'X-Kj-Target': target,
            'X-Kj-Via': 'vpn',
            'X-Api-Key': `{{kj:${ROUTER}.api_key}}`,
            ...headers,
        },
    })
}

async function error(response: Response) {
    const body = (await response.json()) as { error: { code: string; message: string } }
    return body.error
}

describe('a request through the agent’s VPN', () => {
    // The host's own Docker network, as the supervisor tells it: closed whatever the agent says.
    beforeAll(() => setClosedNets(['172.17.0.0/16']))
    afterAll(() => setClosedNets(null))

    test('a private IP goes out through the agent, key in place', async () => {
        const { handle, calls, events } = setup()
        const response = await handle(req('http://192.168.1.1/proxy/network/integration/v1/sites'))
        expect(response.status).toBe(200)
        expect(events.dials).toEqual([
            { agent_id: 42, session: 'sess-1', token: TOKEN, host: '192.168.1.1', port: 80 },
        ])
        const call = calls[0] as Call
        expect(call.url).toBe('http://127.0.0.1:5555/proxy/network/integration/v1/sites')
        const headers = new Headers(call.init.headers)
        expect(headers.get('host')).toBe('192.168.1.1')
        expect(headers.get('x-api-key')).toBe(KEY)
        expect(headers.get('x-kj-via')).toBeNull()
        expect(events.closed).toBe(1)
    })

    test('https to the router accepts its own certificate, and still sends the right Host', async () => {
        const { handle, calls, events } = setup()
        const response = await handle(req('https://192.168.1.1:8443/proxy/network/x'))
        expect(response.status).toBe(200)
        expect(events.dials[0]).toMatchObject({ host: '192.168.1.1', port: 8443 })
        const call = calls[0] as Call
        expect(call.url).toBe('https://127.0.0.1:5555/proxy/network/x')
        expect(new Headers(call.init.headers).get('host')).toBe('192.168.1.1:8443')
        expect(
            (call.init as { tls?: { rejectUnauthorized?: boolean } }).tls?.rejectUnauthorized
        ).toBe(false)
    })

    test('a tailnet address or machine name goes out too', async () => {
        const { handle, events } = setup()
        expect((await handle(req('http://100.64.0.7:8080/status'))).status).toBe(200)
        expect((await handle(req('http://udm:8080/status'))).status).toBe(200)
        expect(events.dials.map((d) => d.host)).toEqual(['100.64.0.7', 'udm'])
    })

    test('a public address or a plain DNS name is refused before the agent is asked anything', async () => {
        const { handle, events } = setup()
        for (const target of ['http://93.184.216.34/', 'https://example.com/']) {
            expect((await error(await handle(req(target)))).code).toBe('KEYCHAIN_NOT_TAILNET')
        }
        expect(events.dials).toHaveLength(0)
    })

    test('loopback, metadata and the host’s own networks are refused', async () => {
        const { handle, events } = setup()
        for (const target of [
            'http://127.0.0.1/',
            'http://169.254.169.254/latest',
            'http://172.17.0.5/',
        ]) {
            const code = (await error(await handle(req(target)))).code
            expect(['KEYCHAIN_PRIVATE_ADDRESS', 'KEYCHAIN_NOT_TAILNET']).toContain(code)
        }
        expect(events.dials).toHaveLength(0)
    })

    test('the destination still has to be one of the credential’s', async () => {
        const { handle, calls, events } = setup()
        const response = await handle(req('http://10.30.0.9/'))
        expect((await error(response)).code).toBe('KEYCHAIN_WRONG_SITE')
        // Nothing was asked of the agent and nothing was sent.
        expect(events.dials).toHaveLength(0)
        expect(calls).toHaveLength(0)
    })

    test('the only way it admits is the agent’s VPN', async () => {
        const { handle, events } = setup()
        const response = await handle(req('http://192.168.1.1/', { 'X-Kj-Via': 'Austral VPN' }))
        expect((await error(response)).code).toBe('KEYCHAIN_BAD_REQUEST')
        expect(events.dials).toHaveLength(0)
    })

    test('when the agent can not open it, the operator reads why, in the agent’s words', async () => {
        const reason = 'Esa dirección no está en la VPN del agente.'
        const { handle, events } = setup({ dialError: reason })
        const response = await handle(req('http://192.168.1.1/'))
        const failure = await error(response)
        expect(failure.code).toBe('KEYCHAIN_UPSTREAM_FAILED')
        expect(failure.message).toBe(reason)
        expect(events.closed).toBe(1)
    })
})
