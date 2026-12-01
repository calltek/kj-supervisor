/**
 * The networks a tailnet's subnet routers serve, as far as this node may use
 * them. Pure: tested without a daemon.
 *
 * With `--accept-routes` a LAN behind a subnet router (a router at
 * 192.168.1.1, a NAS) is reachable through the tailnet. But in userspace mode
 * tailscaled's SOCKS5 sends whatever no route covers out through THIS
 * container's own network (the bridge, the host, the cloud's metadata), so the
 * only safe rule is the one applied before dialing: the address has to be a
 * private-network IP inside a route that a peer of the tailnet announces and the
 * tailnet admin approved. Never a default route (an exit node), never a public
 * network, never the tailnet's own range (that has its own check).
 */

import { inCidr } from '../docker/client/net-policy'
import { isPrivateLan } from './addresses'

/** Shorter prefixes than these are a «whole internet» in disguise (0.0.0.0/1…). */
const MIN_PREFIX_V4 = 8
const MIN_PREFIX_V6 = 16

interface StatusPeer {
    AllowedIPs?: unknown
    TailscaleIPs?: unknown
}

const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []

/** A prefix that is a single host: the peer's own tailnet address, not a route. */
function isHost(cidr: string): boolean {
    const [ip, bits] = cidr.split('/')
    if (!ip) return false
    return bits === undefined || bits === (ip.includes(':') ? '128' : '32')
}

/**
 * The subnet routes in `tailscale status --json`: what each peer is allowed to
 * receive besides its own addresses, private networks only.
 */
export function subnetRoutesFromStatus(status: unknown): string[] {
    const peers = (status as { Peer?: Record<string, StatusPeer> } | null)?.Peer
    if (!peers || typeof peers !== 'object') return []
    const out = new Set<string>()
    for (const peer of Object.values(peers)) {
        const own = new Set(strings(peer?.TailscaleIPs))
        for (const cidr of strings(peer?.AllowedIPs)) {
            const [ip, bits] = cidr.split('/')
            if (!ip || isHost(cidr) || own.has(ip)) continue
            const prefix = bits === undefined ? null : Number(bits)
            if (prefix === null || !Number.isInteger(prefix)) continue
            const v6 = ip.includes(':')
            if (prefix < (v6 ? MIN_PREFIX_V6 : MIN_PREFIX_V4)) continue
            // The route's base has to be a private network: a public range here
            // is never a LAN the credential's owner meant.
            if (!isPrivateLan(ip)) continue
            out.add(cidr)
        }
    }
    return [...out]
}

/** Whether `ip` is a private address inside one of the announced routes. */
export function ipInRoutes(ip: string, routes: readonly string[]): boolean {
    return isPrivateLan(ip) && routes.some((route) => inCidr(ip, route))
}
