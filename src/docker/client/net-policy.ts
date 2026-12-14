/**
 * What an agent may reach (kj-app docs/red-por-agente.md §2): ONE list for
 * its conversations and the person's browser, enforced by the kernel of the
 * agent's own network namespace — the same
 * mechanism as the browser fence (browser-fence.ts), for every uid that is
 * not root.
 *
 * Two chains of ours, the same list in both:
 *  - CONVERSATIONS (`KJNET1-CONV`): the agent user (`bun`, 1000 — the
 *    launcher, its model proxy and the conversations that aren't isolated)
 *    and the isolated conversations (200000–299999);
 *  - the person's BROWSER (`KJNET1-WEB`): each browser uid, jumped to FIRST
 *    (browser uids live in the conversations' range).
 * Both chains end in a verdict (ACCEPT or REJECT), never fall through: a
 * browser uid must not end up in the conversations' chain too.
 *
 * In each chain, in order (on a shared machine the cloud's metadata goes
 * right after kj-keychain, and an `always` endpoint inside the Docker network
 * other than the gateway is dropped: nothing a tenant configures reaches
 * another tenant's agent or the metadata. This host's LAN and a model on the
 * host stay reachable: they are the partner's, and so is the risk — decided
 * 2026-11-09):
 *  1. loopback, DNS to the container's own resolvers;
 *  2. always allowed: kj-keychain on the bridge gateway, and the endpoints
 *     the control lists (the agent's model connections, Kujira's API) — the
 *     launcher's model proxy runs as `bun`, and a model on the host or on
 *     this LAN must keep answering;
 *  3. the FLOOR, no list opens it: link-local (the cloud's metadata), the
 *     container's Docker network (gateway, this supervisor, the host, every
 *     other agent) and the host's own addresses (on a dedicated machine,
 *     all but its web, 80/443 over TCP, which then goes through the list);
 *  4. the list: an allow list ACCEPTs what it names, a deny list REJECTs it;
 *  5. the browser only, with a deny list: the private ranges, REJECTed — it
 *     opens pages of third parties, and those must not reach the client's
 *     LAN or a tailnet. An allow list that names one opens it on purpose;
 *  6. the verdict: an allow list REJECTs the rest, a deny list ACCEPTs it.
 *
 * The conversations of a dedicated machine with no list get only a base floor:
 * link-local and the other metadata services, and the Docker network bar the
 * gateway and kj-keychain's port. The host and the LAN stay open.
 *
 * Root is never fenced: only this supervisor (exec -u 0) runs as root there.
 */
import { isIP } from 'node:net'

export type NetMode = 'allow' | 'deny'

/** One line of a list: an address or a CIDR, optionally some ports. */
export interface NetEntry {
    cidr: string
    ports?: number[]
}

/** An endpoint always reachable: a host (name or address) and maybe a port. */
export interface NetEndpoint {
    host: string
    port?: number
}

/** What the control sends for an agent. Anything missing takes the default. */
export interface NetPolicy {
    mode: NetMode
    entries: NetEntry[]
    always: NetEndpoint[]
}

/** The chains. The name carries a version: change the rules, bump it. */
export const CONV_CHAIN = 'KJNET1-CONV'
export const WEB_CHAIN = 'KJNET1-WEB'
/**
 * Who may use the agent's VPN (kj-app docs/red-por-agente.md §1): everything
 * the team does, whatever the channel; never a client's conversation. Matched
 * on the tunnel's interface and placed FIRST in OUTPUT, so what goes out by the
 * tunnel is decided here and the chains below (which close 100.64/10 on a
 * shared machine and private ranges for a browser) keep deciding the rest.
 * Without a tunnel the interface doesn't exist and nothing matches.
 */
export const VPN_CHAIN = 'KJVPN1'
export const VPN_IF = 'tailscale0'

/** Chains of earlier versions, whose jumps are removed when ours go in. */
export const OLD_CHAINS = ['KJBROWSER2']

/** The uids of the conversations scope: the agent user, and the isolated range. */
export const AGENT_UID = 1000
export const ISOLATED_UIDS = '200000-299999'

/** IPv4 that is not the internet: what a browser is kept out of by default. */
export const PRIVATE_V4 = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '224.0.0.0/3',
]

/** The host's own ports a dedicated machine leaves open: its public web. */
const HOST_WEB_PORTS = [80, 443]

const FLOOR_V4 = ['169.254.0.0/16']
const FLOOR_V6 = ['fe80::/10', '::ffff:0:0/96', 'fd00:ec2::254/128']

/**
 * Closed on a shared machine besides the floor, before any `always`: the
 * metadata services that don't live in link-local (Alibaba's 100.100.100.200,
 * inside CGNAT; Azure's WireServer) and the host's tailnet (CGNAT and
 * Tailscale's IPv6 range). The rest of the LAN stays the partner's.
 */
export const SHARED_CLOSED_V4 = ['100.64.0.0/10', '168.63.129.16/32']
export const SHARED_CLOSED_V6 = ['fd7a:115c:a1e0::/48']

/** The metadata services outside link-local, closed on a dedicated machine too. */
const METADATA_V4 = ['100.100.100.200/32', '168.63.129.16/32']

/** The default: conversations open (bar a dedicated machine's base floor), the browser off the private ranges. */
export function defaultNetPolicy(): NetPolicy {
    return { mode: 'deny', entries: [], always: [] }
}

const MAX_ENTRIES = 256
const MAX_PORTS = 16
const MAX_ENDPOINTS = 64
const HOSTNAME =
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

/** `1.2.3.4`, `1.2.3.0/24`, `2001:db8::/32` → its family, or 0. */
export function cidrFamily(cidr: string): 0 | 4 | 6 {
    const [ip, bits, ...rest] = cidr.split('/')
    if (!ip || rest.length) return 0
    const family = isIP(ip)
    if (family !== 4 && family !== 6) return 0
    if (bits === undefined) return family
    if (!/^\d{1,3}$/.test(bits) || Number(bits) > (family === 4 ? 32 : 128)) return 0
    return family
}

const validPort = (p: unknown): p is number =>
    typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535

function entriesOf(raw: unknown): NetEntry[] {
    const entries: NetEntry[] = []
    for (const e of Array.isArray(raw) ? raw.slice(0, MAX_ENTRIES) : []) {
        const cidr = (e as { cidr?: unknown })?.cidr
        if (typeof cidr !== 'string' || !cidrFamily(cidr)) continue
        const ports = (e as { ports?: unknown }).ports
        const valid = Array.isArray(ports) ? [...new Set(ports.filter(validPort))] : []
        entries.push(valid.length ? { cidr, ports: valid.slice(0, MAX_PORTS) } : { cidr })
    }
    return entries
}

/**
 * The control's policy, kept to what can be written as rules: addresses that
 * parse, ports in range, names that are names. Nothing else ever reaches the
 * helper's shell. A missing or malformed mode is the default policy.
 */
export function normalizeNetPolicy(raw: unknown): NetPolicy {
    const d = defaultNetPolicy()
    if (!raw || typeof raw !== 'object') return d
    const r = raw as { mode?: unknown; entries?: unknown; always?: unknown }
    const always: NetEndpoint[] = []
    for (const e of Array.isArray(r.always) ? r.always.slice(0, MAX_ENDPOINTS) : []) {
        const host = (e as { host?: unknown })?.host
        if (typeof host !== 'string' || !(isIP(host) || HOSTNAME.test(host))) continue
        const port = (e as { port?: unknown }).port
        always.push(validPort(port) ? { host, port } : { host })
    }
    if (r.mode !== 'allow' && r.mode !== 'deny') return { ...d, always }
    return { mode: r.mode, entries: entriesOf(r.entries), always }
}

/** Is this policy anything other than the default? Then failing to apply it stops the agent. */
export function isCustomNetPolicy(p: NetPolicy): boolean {
    const n = normalizeNetPolicy(p)
    return n.mode !== 'deny' || n.entries.length > 0
}

/** The endpoints of `always` with their names resolved: what goes in the rules. */
export interface ResolvedEndpoint {
    ip: string
    port?: number
}

/** Where the agent is, read off its container and this host. */
export interface NetTargets {
    /** The container's resolvers: DNS goes to these only. */
    nameservers: string[]
    /** The host's own addresses. */
    host_ips: string[]
    /** The container's Docker network, as CIDRs (gateway, supervisor, other agents). */
    docker_nets: string[]
    /** The bridge gateway, where kj-keychain listens for the agents. */
    gateway: string | null
    keychain_port: number
    /**
     * kj-keychain on its own network (keychain-network.ts), where agents made
     * by this supervisor call it. Inside `docker_nets`, so on a shared machine
     * the floor would close it: only its agents' port is opened, before.
     */
    keychain_ip?: string | null
    always: ResolvedEndpoint[]
    /**
     * A shared machine (tenancy.ts): the conversations always get the floor —
     * one tenant must not reach another's agent, this supervisor or the
     * cloud's metadata — and no `always` endpoint opens it. The LAN is left
     * as on a dedicated machine: it is the partner's, and so is the risk. That
     * includes the host's OTHER Docker networks (`docker_nets` is only this
     * container's): they are kept apart by Docker's isolation between
     * bridges, not by these rules. On a
     * dedicated machine the conversations stay as they were before lists
     * existed: open, until someone writes a list for them.
     */
    shared?: boolean
    /**
     * Shared only: ports of the host the conversations may reach (a model
     * installed on it), opened by the partner. On its gateway and addresses.
     */
    shared_ports?: number[]
    /**
     * The isolated uids that may use the agent's VPN (vpn-manager.ts): the
     * team's conversations that run as their own user (a person's device
     * channel) and the people's browsers. Root and uid 1000 always may; every
     * other uid — a client's conversation, or one not yet known — may not.
     */
    vpn_uids?: number[]
}

/**
 * An address as a number, for CIDR checks. Null if it doesn't parse (a zone
 * like `%eth0`, anything odd): callers treat that as closed.
 */
function ipValue(ip: string): { family: 4 | 6; value: bigint } | null {
    // An IPv6 ending in an IPv4 (`::ffff:169.254.169.254`): the IPv4 as two groups.
    const embedded = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (embedded && isIP(ip) === 6) {
        const v4 = ipValue(embedded[2] as string)
        if (!v4) return null
        const hi = ((v4.value >> 16n) & 0xffffn).toString(16)
        const lo = (v4.value & 0xffffn).toString(16)
        return ipValue(`${embedded[1]}${hi}:${lo}`)
    }
    const family = isIP(ip)
    if (family === 4) {
        const n = ip.split('.').reduce((acc, p) => (acc << 8n) + BigInt(Number(p)), 0n)
        return { family: 4, value: n }
    }
    if (family === 6) {
        const [head, tail = ''] = ip.split('::')
        const h = head ? head.split(':') : []
        const t = tail ? tail.split(':') : []
        const groups = ip.includes('::')
            ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
            : h
        if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null
        return { family: 6, value: groups.reduce((acc, g) => (acc << 16n) + BigInt(`0x${g}`), 0n) }
    }
    return null
}

/** Is `ip` inside `cidr`? Families must match. */
export function inCidr(ip: string, cidr: string): boolean {
    const [base, bits] = cidr.split('/')
    const a = ipValue(ip)
    const b = ipValue(base ?? '')
    if (!a || !b || a.family !== b.family) return false
    const width = a.family === 4 ? 32 : 128
    // A malformed mask (`1.2.3.4/`, `/abc`, `/40`) matches nothing, never everything.
    if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > width)) return false
    const prefix = bits === undefined ? width : Number(bits)
    const shift = BigInt(width - prefix)
    return a.value >> shift === b.value >> shift
}

/**
 * The `always` endpoints a shared machine lets through before the floor: one
 * port each (an endpoint without one would open every port of the gateway or
 * a LAN host), not inside the Docker network (another tenant's agent, this
 * supervisor) unless it's the gateway — a model on the host — and never what
 * `SHARED_CLOSED` or the floor close. An address that doesn't parse is
 * dropped: closed by default.
 */
function sharedAlways(t: NetTargets): ResolvedEndpoint[] {
    const closed = [...FLOOR_V4, ...FLOOR_V6, ...SHARED_CLOSED_V4, ...SHARED_CLOSED_V6]
    return t.always.filter(
        (e) =>
            e.port !== undefined &&
            ipValue(e.ip) !== null &&
            !closed.some((n) => inCidr(e.ip, n)) &&
            (e.ip === t.gateway || !t.docker_nets.some((n) => inCidr(e.ip, n)))
    )
}

const only = (ips: string[], family: 4 | 6) => ips.filter((ip) => cidrFamily(ip) === family)

function portRules(head: string, ports: number[] | undefined, verdict: string): string[] {
    if (!ports?.length) return [`${head} -j ${verdict}`]
    return ports.flatMap((p) =>
        ['tcp', 'udp'].map((proto) => `${head} -p ${proto} --dport ${p} -j ${verdict}`)
    )
}

/** One chain's rules, for one family. The browser has no IPv6 but loopback and DNS. */
export function chainRules(
    chain: string,
    scope: Pick<NetPolicy, 'mode' | 'entries'>,
    t: NetTargets,
    family: 4 | 6,
    browser = false
): string[] {
    const a = `-A ${chain}`
    const out = [`${a} -o lo -j ACCEPT`]
    // The replies of a connection already let in or out. Without it, what the
    // launcher answers to kj-keychain (the way out through the VPN, port
    // KEYCHAIN_DIAL_PORT of kj-agent-base) leaves from an ephemeral port the
    // floor rejects, and every credential «via vpn» hangs. A NEW connection
    // still goes through every rule below.
    if (!browser) out.push(`${a} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`)
    for (const ip of only(t.nameservers, family))
        for (const p of ['udp', 'tcp']) out.push(`${a} -d ${ip} -p ${p} --dport 53 -j ACCEPT`)
    if (family === 6 && browser) {
        out.push(`${a} -j REJECT`)
        return out
    }
    if (family === 4 && t.gateway && cidrFamily(t.gateway) === 4)
        out.push(`${a} -d ${t.gateway} -p tcp --dport ${t.keychain_port} -j ACCEPT`)
    if (t.keychain_ip && cidrFamily(t.keychain_ip) === family)
        out.push(`${a} -d ${t.keychain_ip} -p tcp --dport ${t.keychain_port} -j ACCEPT`)
    // The partner's open ports, on every address the host has. Before the
    // rejects below; never a link-local one, and never for the browser.
    if (t.shared && !browser && family === 4) {
        const host = [...new Set([t.gateway ?? '', ...t.host_ips])].filter(
            (ip) => cidrFamily(ip) === 4 && !FLOOR_V4.some((n) => inCidr(ip, n))
        )
        for (const ip of host)
            for (const port of t.shared_ports ?? [])
                out.push(`${a} -d ${ip} -p tcp --dport ${port} -j ACCEPT`)
    }
    // The full floor: always for the browser and on a shared machine; for the
    // conversations of a dedicated one, only once a list exists (without one
    // they get the base floor below).
    const floored = browser || !!t.shared || isCustomNetPolicy({ ...scope, always: [] })
    const floor = !floored
        ? []
        : family === 4
          ? [...FLOOR_V4, ...only(t.docker_nets, 4)]
          : [...FLOOR_V6, ...only(t.docker_nets, 6)]
    // The host's own addresses. On a dedicated machine its web (80/443) stays
    // reachable: it's what the internet sees, and a client serving its shop on
    // the same machine as the agent must be able to log in there (Austral,
    // 2026-11-16). It still goes through the list below. Shared: all closed.
    const hostFloor = !floored
        ? []
        : only(t.host_ips, family).flatMap((ip) =>
              t.shared
                  ? [`${a} -d ${ip} -j REJECT`]
                  : [
                        `${a} -d ${ip} ! -p tcp -j REJECT`,
                        `${a} -d ${ip} -p tcp -m multiport ! --dports ${HOST_WEB_PORTS.join(',')} -j REJECT`,
                    ]
          )
    // Shared: the metadata goes BEFORE `always`, and `always` drops what
    // would cross to another tenant, so a model endpoint can't open either.
    // The floor itself then comes before the list, as on a dedicated machine.
    if (t.shared)
        for (const n of family === 4
            ? [...FLOOR_V4, ...SHARED_CLOSED_V4]
            : [...FLOOR_V6, ...SHARED_CLOSED_V6])
            out.push(`${a} -d ${n} -j REJECT`)
    for (const e of t.shared ? sharedAlways(t) : t.always)
        if (cidrFamily(e.ip) === family)
            out.push(...portRules(`${a} -d ${e.ip}`, e.port ? [e.port] : undefined, 'ACCEPT'))
    // The base floor of a dedicated machine with no list: not the other agents,
    // not this supervisor, not the cloud's metadata. The host (the gateway and
    // its own addresses) and the LAN stay open. kj-keychain's port is let
    // through on the whole Docker network: its address changes when it is
    // recreated, and these rules are not rewritten then.
    if (!floored) {
        if (family === 4 && t.gateway && cidrFamily(t.gateway) === 4)
            out.push(`${a} -d ${t.gateway} -j ACCEPT`)
        for (const n of only(t.docker_nets, family))
            out.push(`${a} -d ${n} -p tcp --dport ${t.keychain_port} -j ACCEPT`)
        for (const n of family === 4
            ? [...FLOOR_V4, ...METADATA_V4, ...only(t.docker_nets, 4)]
            : [...FLOOR_V6, ...only(t.docker_nets, 6)])
            out.push(`${a} -d ${n} -j REJECT`)
    }
    for (const n of floor) out.push(`${a} -d ${n} -j REJECT`)
    out.push(...hostFloor)
    const hit = scope.mode === 'allow' ? 'ACCEPT' : 'REJECT'
    for (const e of scope.entries)
        if (cidrFamily(e.cidr) === family) out.push(...portRules(`${a} -d ${e.cidr}`, e.ports, hit))
    if (browser && scope.mode === 'deny' && family === 4)
        for (const n of PRIVATE_V4) out.push(`${a} -d ${n} -j REJECT`)
    out.push(`${a} -j ${scope.mode === 'allow' ? 'REJECT' : 'ACCEPT'}`)
    return out
}

/** The VPN chain: root (the supervisor's own work), the agent user, the uids allowed; nothing else. */
export function vpnRules(t: Pick<NetTargets, 'vpn_uids'>): string[] {
    const a = `-A ${VPN_CHAIN}`
    const uids = [...new Set((t.vpn_uids ?? []).filter((u) => Number.isInteger(u) && u > 0))]
    return [
        `${a} -m owner --uid-owner 0 -j ACCEPT`,
        `${a} -m owner --uid-owner ${AGENT_UID} -j ACCEPT`,
        ...uids.sort((x, y) => x - y).map((u) => `${a} -m owner --uid-owner ${u} -j ACCEPT`),
        `${a} -j REJECT`,
    ]
}

/**
 * What comes IN by the tunnel: only the replies to what the agent opened. With
 * `--netfilter-mode=off` tailscaled filters nothing, so without this any port
 * the agent listens on (a dev server, a debugger) would be open to every node
 * of the tailnet its ACLs let through.
 */
export const VPN_IN_CHAIN = 'KJVPN1-IN'

export function vpnInRules(): string[] {
    const a = `-A ${VPN_IN_CHAIN}`
    return [`${a} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`, `${a} -j DROP`]
}

function table(policy: NetPolicy, t: NetTargets, family: 4 | 6): string {
    return [
        '*filter',
        `:${CONV_CHAIN} - [0:0]`,
        `:${WEB_CHAIN} - [0:0]`,
        `:${VPN_CHAIN} - [0:0]`,
        `:${VPN_IN_CHAIN} - [0:0]`,
        ...chainRules(CONV_CHAIN, policy, t, family),
        ...chainRules(WEB_CHAIN, policy, t, family, true),
        ...vpnRules(t),
        ...vpnInRules(),
        'COMMIT',
    ].join('\n')
}

/**
 * The helper's script: both chains replaced in one commit per family, then
 * the jumps — a browser uid's first, then the conversations' — each added
 * once, then the old version's jumps removed. Ends with `netpolicy` only if
 * every jump is in place.
 */
export function buildNetPolicyScript(
    policy: NetPolicy,
    t: NetTargets,
    browserUid?: number
): string {
    if (browserUid !== undefined && (!Number.isInteger(browserUid) || browserUid <= 0))
        throw new Error(`bad browser uid: ${browserUid}`)
    const p = normalizeNetPolicy(policy)
    const jumps = [
        `OUTPUT -m owner --uid-owner ${AGENT_UID} -j ${CONV_CHAIN}`,
        `OUTPUT -m owner --uid-owner ${ISOLATED_UIDS} -j ${CONV_CHAIN}`,
    ]
    const web = browserUid ? `OUTPUT -m owner --uid-owner ${browserUid} -j ${WEB_CHAIN}` : null
    const old = OLD_CHAINS.join('|')
    const vpnJump = `OUTPUT -o ${VPN_IF} -j ${VPN_CHAIN}`
    const vpnInJump = `INPUT -i ${VPN_IF} -j ${VPN_IN_CHAIN}`
    return [
        'set -eu',
        'TABLES=iptables',
        `iptables-restore -w -n <<'R'\n${table(p, t, 4)}\nR`,
        'if [ -e /proc/net/if_inet6 ]; then',
        '    TABLES="iptables ip6tables"',
        `    ip6tables-restore -w -n <<'R'\n${table(p, t, 6)}\nR`,
        'fi',
        'for T in $TABLES; do',
        // Appended, so a browser's jump inserted at the top stays first.
        ...jumps.map((j) => `    $T -w -C ${j} 2>/dev/null || $T -w -A ${j}`),
        ...(web
            ? [`    $T -w -C ${web} 2>/dev/null || $T -w -I ${web.replace('OUTPUT', 'OUTPUT 1')}`]
            : []),
        // The VPN's jump goes first of all, above a browser's: insert it on
        // top unless it already is, then drop any copy further down.
        `    if [ "$($T -w -S OUTPUT | sed -n 2p)" != "-A ${vpnJump}" ]; then`,
        `        $T -w -I ${vpnJump.replace('OUTPUT', 'OUTPUT 1')}`,
        `        $T -w -L OUTPUT -n --line-numbers | awk 'NR>3 && $2=="${VPN_CHAIN}" {print $1}' | sort -rn | while read -r N; do $T -w -D OUTPUT "$N"; done`,
        '    fi',
        // Into the agent by the tunnel: first of INPUT (nothing else of ours is there).
        `    $T -w -C ${vpnInJump} 2>/dev/null || $T -w -I ${vpnInJump.replace('INPUT', 'INPUT 1')}`,
        ...jumps.map((j) => `    $T -w -C ${j}`),
        ...(web ? [`    $T -w -C ${web}`] : []),
        `    $T -w -C ${vpnJump}`,
        `    $T -w -C ${vpnInJump}`,
        `    $T -w -S OUTPUT | sed -n -E 's/^-A (.* -j (${old}))$/\\1/p' | while read -r R; do $T -w -D $R; done`,
        'done',
        'echo netpolicy',
    ].join('\n')
}
