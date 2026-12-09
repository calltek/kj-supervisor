/**
 * Who this machine serves (kj-backend docs/servidor-compartido.md).
 *
 * DEDICATED, the default and every machine until now: one organization, its
 * own box. SHARED: the agents of several organizations — a partner's clients,
 * or Kujira's demos — on one machine. A shared machine is STRICTER than a
 * dedicated one, never the same: one tenant must not reach, read or starve
 * another: not its agents, not this supervisor, not the cloud's metadata, and
 * no VPN. The machine's LAN and a model on the host stay reachable: they are
 * the partner's, and so is the risk (decided 2026-11-09).
 *
 * The control says which one this is (`server:hello` ack, `server:tenancy`).
 * The supervisor refuses on its side too: two locks, so a bug in one of them
 * doesn't put a tenant on a machine that would let it through.
 *
 * What applies to EVERY machine lives here too, so both paths read it from one
 * place: the pids cap on agents and the limits on our helper containers.
 */

export type Tenancy = 'dedicated' | 'shared'

/** The control's word for it (`SHARED` / `DEDICATED`), or anything else → dedicated. */
export function normalizeTenancy(raw: unknown): Tenancy {
    return typeof raw === 'string' && raw.toLowerCase() === 'shared' ? 'shared' : 'dedicated'
}

/** SSH and the Docker API: opening them hands the machine to the tenants. */
const NEVER_SHARED_PORTS = [22, 2375, 2376]

/**
 * The host ports the partner opened to the agents of a shared machine, as the
 * control sends them. The control refuses the same ones: a second lock.
 */
export function normalizeSharedPorts(raw: unknown): number[] {
    if (!Array.isArray(raw)) return []
    const ports = raw.filter(
        (p): p is number =>
            Number.isInteger(p) && p > 0 && p < 65536 && !NEVER_SHARED_PORTS.includes(p)
    )
    return [...new Set(ports)].sort((a, b) => a - b).slice(0, 10)
}

/**
 * Processes (threads count) one agent container may have, on every machine.
 * A fork bomb in one agent otherwise exhausts the host's pids. Generous on
 * purpose: Chromium, Playwright and several conversations run hundreds of
 * threads, and a cap that trips a real agent is worse than none.
 */
export const AGENT_PIDS_LIMIT = 4096

/** Our own short-lived helpers (seed, backup, restore, network rules, quotas). */
export const HELPER_LIMITS = {
    Memory: 512 * 1024 * 1024,
    PidsLimit: 256,
} as const

/** The posture of a helper that needs no capability at all. */
export const HELPER_HARDENING = {
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges'],
} as const

/**
 * The uids a remapped container needs: the isolated conversations run as
 * 200000-299999 (net-policy.ts ISOLATED_UIDS). Docker's default remap gives
 * 65536, and then neither their `exec -u` nor the rules naming them work;
 * prepare-shared-host.sh gives `dockremap` 400000.
 */
export const USERNS_MIN_IDS = 300_000

/** Where agent images come from. On a shared machine nothing else is run. */
export const AGENT_IMAGE_REGISTRY = 'ghcr.io/calltek/'

/** Disk one agent may use on a shared machine when the control doesn't say. */
export const SHARED_DEFAULT_DISK_GB = 20

/** The agent's disk ceiling, on the container so a recreate or a restart keeps it. */
export const KJ_LABEL_DISK_GB = 'so.kujira.disk-gb'

/**
 * The disk ceiling of an agent, in GB, or null for none: the control's value;
 * without one, the shared default on a shared machine and nothing on a
 * dedicated one.
 */
export function effectiveDiskGb(disk_gb: unknown, shared: boolean): number | null {
    if (typeof disk_gb === 'number' && Number.isFinite(disk_gb) && disk_gb > 0)
        return Math.ceil(disk_gb)
    return shared ? SHARED_DEFAULT_DISK_GB : null
}

export interface SharedSpawnCheck {
    image_tag: string
    memory_mb: number
    cpu: number
    network_privileged?: boolean
    /** How the image isolates conversations (hardening.ts `isolationModeOf`). */
    isolation_mode: 'none' | 'root' | 'exec'
}

/** Why an agent can't start on a shared machine, as a machine code. */
export type SharedRefusal =
    | 'shared_no_limits'
    | 'shared_network_privileged'
    | 'shared_root_isolation'
    | 'shared_foreign_image'

/**
 * Null when the agent may start on a shared machine; otherwise the first
 * reason it may not. Pure, so the rule is tested without Docker.
 */
export function sharedSpawnRefusal(c: SharedSpawnCheck): SharedRefusal | null {
    if (!(c.memory_mb > 0) || !(c.cpu > 0)) return 'shared_no_limits'
    if (c.network_privileged) return 'shared_network_privileged'
    if (c.isolation_mode === 'root') return 'shared_root_isolation'
    if (!c.image_tag.startsWith(AGENT_IMAGE_REGISTRY)) return 'shared_foreign_image'
    return null
}

/** What the panel shows (the control translates by code; this is the log's). */
export const SHARED_REFUSAL_TEXT: Record<SharedRefusal, string> = {
    shared_no_limits: 'shared server: the agent needs a memory and CPU limit',
    shared_network_privileged: 'shared server: privileged networking (VPN) is not available',
    shared_root_isolation: 'shared server: images with a root launcher are not allowed',
    shared_foreign_image: `shared server: only images from ${AGENT_IMAGE_REGISTRY} run here`,
}

export class SharedSpawnRefusedError extends Error {
    constructor(readonly code: SharedRefusal) {
        super(SHARED_REFUSAL_TEXT[code])
        this.name = 'SharedSpawnRefusedError'
    }
}

/** The agent is already at its disk ceiling: it doesn't start until it has room. */
export class DiskLimitError extends Error {
    constructor(
        readonly used_mb: number,
        readonly limit_mb: number
    ) {
        super(`disk limit reached: ${used_mb} MB used of ${limit_mb} MB`)
        this.name = 'DiskLimitError'
    }
}

/**
 * Whether this host can be shared, reported in `server:hello` so the panel
 * only offers «Compartir con mis clientes» where it holds. `missing` names
 * what sharing can't do without; `optional` what would harden it further but
 * means changing the whole Docker of the machine — which may run the
 * client's own services, so Kujira never asks for it (decided 2026-11-12).
 * The disk ceiling is this supervisor's job anyway (disk-watch.ts): XFS
 * quotas only make it hard where they already exist.
 */
export interface SharedReadiness {
    ready: boolean
    missing: Array<'network_rules'>
    optional: Array<'userns_remap' | 'disk_quota'>
}

export function sharedReadiness(h: {
    userns_remap: boolean
    disk_quota: boolean
    network_rules: boolean
}): SharedReadiness {
    const missing: SharedReadiness['missing'] = []
    if (!h.network_rules) missing.push('network_rules')
    const optional: SharedReadiness['optional'] = []
    if (!h.userns_remap) optional.push('userns_remap')
    if (!h.disk_quota) optional.push('disk_quota')
    return { ready: missing.length === 0, missing, optional }
}

/** Above this share of its ceiling an agent's disk gets a warning. */
export const DISK_WARN_RATIO = 0.8

export type DiskLevel = 'ok' | 'warn' | 'full'

/** Where an agent's disk stands against its ceiling. Pure. */
export function diskLevel(used_bytes: number, limit_bytes: number): DiskLevel {
    if (!(limit_bytes > 0)) return 'ok'
    if (used_bytes >= limit_bytes) return 'full'
    return used_bytes >= limit_bytes * DISK_WARN_RATIO ? 'warn' : 'ok'
}

/** XFS project id of an agent's home volume (one project per agent). */
export function quotaProjectId(agent_id: number): number {
    if (!Number.isInteger(agent_id) || agent_id <= 0) throw new Error(`bad agent id: ${agent_id}`)
    return 1_000_000 + agent_id
}

/**
 * The quota helper's script: make the volume's directory an XFS project and
 * cap it. `mount` is the XFS filesystem Docker's root lives on, `dir` the
 * volume's `_data` under it. Both come from the daemon, never from the
 * control, and are checked to be plain absolute paths before they get here.
 *
 * Two things only a real disk showed (2026-11-08): `xfs_quota` needs the
 * filesystem's block device, which a container doesn't have — so the script
 * makes the node from the mount's major:minor (CAP_MKNOD) — and it exits 0
 * when it fails. So nothing is taken on its word: the script reads back the
 * directory's project and the project's limit, and only then says `quota`.
 */
export function buildQuotaScript(mount: string, dir: string, project: number, gb: number): string {
    const safe = /^\/[A-Za-z0-9._/-]+$/
    if (!safe.test(mount) || !safe.test(dir)) throw new Error('bad quota path')
    if (!Number.isInteger(project) || project <= 0) throw new Error('bad quota project')
    if (!Number.isInteger(gb) || gb <= 0 || gb > 10_000) throw new Error('bad quota size')
    const kb = gb * 1024 * 1024
    const row = `awk -v m=${mount} '$5==m'`
    return [
        'set -eu',
        `src=$(${row} /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $(i+2); exit}}')`,
        `majmin=$(${row} /proc/self/mountinfo | awk '{print $3; exit}')`,
        'case "$src" in /dev/*) ;; *) echo "no block device under the mount" >&2; exit 3 ;; esac',
        '[ -b "$src" ] || { mkdir -p "$(dirname "$src")"; mknod "$src" b "${majmin%%:*}" "${majmin##*:}"; }',
        `xfs_quota -x -c 'project -s -p ${dir} ${project}' ${mount} >/dev/null`,
        `xfs_quota -x -c 'limit -p bhard=${gb}g ${project}' ${mount}`,
        `xfs_io -r -c lsproj ${dir} | grep -q 'projid = ${project}$' || { echo 'project not set' >&2; exit 4; }`,
        `xfs_quota -x -c 'report -p -n -N' ${mount} | awk '$1=="#${project}" && $4==${kb} {f=1} END {exit !f}' || { echo 'limit not set' >&2; exit 5; }`,
        'echo quota',
    ].join('\n')
}
