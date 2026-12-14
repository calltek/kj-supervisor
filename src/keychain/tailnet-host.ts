/**
 * Whether a host belongs to the tailnet: a Tailscale address (100.64.0.0/10,
 * fd7a:115c:a1e0::/48) or a MagicDNS name (one label, or under `.ts.net`).
 * What the agent's VPN (`X-Kj-Via: vpn`) may be asked for goes through it.
 * Pure: tested without a socket.
 */

import { isIP } from 'node:net'

import { parseIPv6 } from './addresses'
import { normalizeHost } from './sites'

export function isTailnetHost(raw: string): boolean {
    const host = normalizeHost(raw)
    if (!host || host === 'localhost') return false
    const family = isIP(host)
    if (family === 4) {
        const [a, b] = host.split('.').map(Number) as [number, number]
        return a === 100 && b >= 64 && b <= 127
    }
    if (family === 6) {
        const words = parseIPv6(host)
        return words !== null && words[0] === 0xfd7a && words[1] === 0x115c && words[2] === 0xa1e0
    }
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host))
        return false
    return !host.includes('.') || host.endsWith('.ts.net')
}
