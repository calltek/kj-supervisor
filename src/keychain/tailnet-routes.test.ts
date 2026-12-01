import { describe, expect, test } from 'bun:test'

import { ipInRoutes, subnetRoutesFromStatus } from './tailnet-routes'

const status = {
    Peer: {
        'nodekey:a': {
            TailscaleIPs: ['100.64.0.2', 'fd7a:115c:a1e0::2'],
            AllowedIPs: [
                '100.64.0.2/32',
                'fd7a:115c:a1e0::2/128',
                '192.168.1.0/24',
                '10.20.0.0/16',
            ],
        },
        'nodekey:b': {
            // An exit node, a public range and a route so wide it is the internet in disguise.
            TailscaleIPs: ['100.64.0.3'],
            AllowedIPs: ['100.64.0.3/32', '0.0.0.0/0', '::/0', '8.8.8.0/24', '10.0.0.0/4'],
        },
        'nodekey:c': { TailscaleIPs: ['100.64.0.4'], AllowedIPs: ['100.64.0.4/32'] },
    },
}

describe('subnetRoutesFromStatus', () => {
    test('keeps the private networks a peer announces, and nothing else', () => {
        expect(subnetRoutesFromStatus(status).sort()).toEqual(['10.20.0.0/16', '192.168.1.0/24'])
    })

    test('an unreadable status announces nothing', () => {
        expect(subnetRoutesFromStatus(null)).toEqual([])
        expect(subnetRoutesFromStatus({})).toEqual([])
        expect(subnetRoutesFromStatus({ Peer: { x: { AllowedIPs: 'nope' } } })).toEqual([])
    })
})

describe('ipInRoutes', () => {
    const routes = ['192.168.1.0/24', '10.20.0.0/16']

    test('a private IP inside a route is reachable', () => {
        expect(ipInRoutes('192.168.1.1', routes)).toBe(true)
        expect(ipInRoutes('10.20.3.4', routes)).toBe(true)
    })

    test('outside the routes, or not private, it is not', () => {
        expect(ipInRoutes('192.168.2.1', routes)).toBe(false)
        expect(ipInRoutes('172.16.0.1', routes)).toBe(false)
        expect(ipInRoutes('8.8.8.8', ['8.8.8.0/24'])).toBe(false)
        expect(ipInRoutes('192.168.1.1', [])).toBe(false)
    })
})
