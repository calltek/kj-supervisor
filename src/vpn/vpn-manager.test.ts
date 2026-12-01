import { describe, expect, test } from 'bun:test'

import type { KJLogger } from '../logger'
import { VpnManager, type VpnDocker } from './vpn-manager'

const silent = {
    info: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    error: () => undefined,
    child: () => silent,
} as unknown as KJLogger

/** A Docker that only keeps the uids let through the tunnel and counts rule writes. */
function fakeDocker() {
    const allowed = new Map<number, Set<number>>()
    let policyWrites = 0
    const docker = {
        allowVpnUid: (agent_id: number, uid: number) => {
            const set = allowed.get(agent_id) ?? new Set<number>()
            if (set.has(uid)) return false
            set.add(uid)
            allowed.set(agent_id, set)
            return true
        },
        applyNetPolicy: async () => {
            policyWrites++
        },
        forgetVpnUids: (agent_id: number) => allowed.delete(agent_id),
    } as unknown as VpnDocker
    return { docker, allowed, writes: () => policyWrites }
}

describe('who may use the tunnel', () => {
    test("a client's conversation never gets its uid through", async () => {
        const d = fakeDocker()
        const vpn = new VpnManager({ docker: d.docker, push: () => undefined, logger: silent })
        vpn.want(7, 'kujira-gaz-7')
        vpn.markSession(7, 's-client', true)
        await vpn.onUid(7, 'c1', 's-client', 200001)
        expect(d.allowed.get(7)?.has(200001) ?? false).toBe(false)
    })

    test('an unknown session stays out (nothing said = not the team)', async () => {
        const d = fakeDocker()
        const vpn = new VpnManager({ docker: d.docker, push: () => undefined, logger: silent })
        vpn.want(7, 'kujira-gaz-7')
        await vpn.onUid(7, 'c1', 's-never-seen', 200002)
        expect(d.allowed.get(7)?.has(200002) ?? false).toBe(false)
    })

    test("the team's isolated conversation and a person's browser get through", async () => {
        const d = fakeDocker()
        const vpn = new VpnManager({ docker: d.docker, push: () => undefined, logger: silent })
        vpn.want(7, 'kujira-gaz-7')
        vpn.markSession(7, 's-team', false)
        await vpn.onUid(7, 'c1', 's-team', 200003)
        await vpn.onUid(7, 'c1', 'kj-browser-5', 200004, true)
        expect([...(d.allowed.get(7) ?? [])].sort()).toEqual([200003, 200004])
        expect(d.writes()).toBe(2)
    })

    test('a session seen once as a client stays one', async () => {
        const d = fakeDocker()
        const vpn = new VpnManager({ docker: d.docker, push: () => undefined, logger: silent })
        vpn.want(7, 'kujira-gaz-7')
        vpn.markSession(7, 's', true)
        vpn.markSession(7, 's', false)
        await vpn.onUid(7, 'c1', 's', 200005)
        expect(d.allowed.get(7)?.has(200005) ?? false).toBe(false)
    })
})

describe('off without forgetting the accounts', () => {
    /** A sidecar whose tailscale is off (`down`) and has two saved accounts. */
    function stoppedSidecar() {
        const ran: string[] = []
        let running = false
        const docker = {
            execInVpnSidecar: async (_id: number, cmd: string[]) => {
                const verb = cmd.slice(2).join(' ')
                ran.push(verb.split(' ')[0] ?? '')
                if (verb === 'switch --list')
                    return {
                        code: 0,
                        output: 'ID Tailnet Account\naa1 uno.github a@x*\nbb2 dos.github b@x\n',
                    }
                if (verb.startsWith('status'))
                    return {
                        code: 0,
                        output: JSON.stringify({ BackendState: running ? 'Running' : 'Stopped' }),
                    }
                if (verb.startsWith('up')) running = true
                return { code: 0, output: '' }
            },
            listKjContainers: async () => [],
        } as unknown as VpnDocker
        return { docker, ran }
    }

    test('choosing an account while off brings it back up, even the active one', async () => {
        const s = stoppedSidecar()
        const vpn = new VpnManager({
            docker: s.docker,
            push: () => undefined,
            logger: silent,
            setTimer: (() => 0) as never,
        })
        vpn.want(7, 'kujira-gaz-7')
        await vpn.switchTo(7, 'aa1')
        expect(s.ran).toContain('up')
    })
})

describe('down', () => {
    function runningSidecar() {
        const ran: string[] = []
        let resolv =
            '# kj-vpn begin\nnameserver 100.100.100.100\n# kj-vpn end\nnameserver 1.1.1.1\n'
        const docker = {
            execInVpnSidecar: async (_id: number, cmd: string[]) => {
                ran.push(cmd.slice(2).join(' '))
                return { code: 0, output: '' }
            },
            listKjContainers: async () => [{ agent_id: 7, container_id: 'c7' }],
            readResolvConf: async () => resolv,
            writeResolvConf: async (_c: string, next: string) => {
                resolv = next
            },
        } as unknown as VpnDocker
        return { docker, ran, resolv: () => resolv }
    }

    test('turns it off and gives the agent its resolver back', async () => {
        const s = runningSidecar()
        const vpn = new VpnManager({
            docker: s.docker,
            push: () => undefined,
            logger: silent,
            setTimer: (() => 0) as never,
        })
        vpn.want(7, 'kujira-gaz-7')
        await vpn.down(7)
        expect(s.ran).toEqual(['down'])
        expect(s.resolv()).toBe('nameserver 1.1.1.1\n')
    })

    test('without the VPN on there is nothing to turn off', async () => {
        const s = runningSidecar()
        const vpn = new VpnManager({ docker: s.docker, push: () => undefined, logger: silent })
        await expect(vpn.down(7)).rejects.toThrow('not_connected')
        expect(s.ran).toEqual([])
    })
})
