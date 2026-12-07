/**
 * Retiene los turnos automáticos cuando la máquina se queda sin memoria.
 *
 * El 7-dic bigbrain (7,7 GB, 13 agentes) se quedó sin memoria: diez
 * aprobaciones de golpe y treinta correos a la vez abrieron unos cuarenta
 * procesos de Claude. Cada agente tiene su tope de sesiones, pero nadie miraba
 * la máquina entera.
 *
 * - **Lo que escribe una persona entra siempre.** Sólo se retiene lo que el
 *   control marca `background` (correo, eventos, tareas, decisiones en salas,
 *   encargos entre agentes). Sin la marca, o con un control anterior, entra.
 * - **Sin número fijo de turnos**: se retiene sólo con menos memoria disponible
 *   que la reserva (`MemAvailable` del host). Un umbral mal puesto retrasa un
 *   correo, no a una persona.
 * - **En orden**: si ya hay alguno esperando, los siguientes van detrás aunque
 *   haya sitio. Sale uno por vuelta, para que la memoria refleje el anterior.
 * - **Antes de esperar se piden sesiones paradas** a los contenedores
 *   (`reap_idle`): muchas veces basta con eso.
 * - **No espera para siempre**: pasado `maxWaitMs` entra igualmente. Cada
 *   espera queda en el log con su duración, para ajustar la reserva.
 *
 * El ack al control es «aceptado» en cuanto se retiene: el control no lo
 * reintenta. Si el supervisor se reinicia con turnos retenidos, el control los
 * vuelve a entregar al reconectar (los turnos sin respuesta).
 */

import type { KJLogger } from '../logger'

export interface HeldInput {
    request_id: string
    agent_id: number
    background?: boolean
}

export type WriteOutcome = { ok: boolean; reason?: string }

export interface TurnAdmissionDeps<T extends HeldInput> {
    /** MB the host can still hand out (MemAvailable). null = unknown → never hold. */
    availableMb: () => number | null
    totalMb: number
    write: (payload: T) => WriteOutcome
    /** Ask every container to close its idle sessions. */
    reapIdle: () => void
    logger: KJLogger
    now?: () => number
    reserveMb?: number
    maxWaitMs?: number
    tickMs?: number
}

interface Waiting<T> {
    payload: T
    since: number
}

/** 1 GB, or a tenth of the machine on a big one. */
export function defaultReserveMb(totalMb: number): number {
    return Math.max(1024, Math.round(totalMb * 0.1))
}

export class TurnAdmission<T extends HeldInput> {
    private readonly queue: Waiting<T>[] = []
    private readonly now: () => number
    private readonly reserveMb: number
    private readonly maxWaitMs: number
    private readonly tickMs: number
    private readonly logger: KJLogger
    private timer: ReturnType<typeof setInterval> | null = null
    private lastReap = Number.NEGATIVE_INFINITY

    /** Never ask twice in this window: a reap takes a moment to free memory. */
    static readonly REAP_EVERY_MS = 30_000
    /** A turn whose agent has no stream is given up after this. */
    static readonly NO_STREAM_GIVE_UP_MS = 30 * 60_000

    constructor(private readonly deps: TurnAdmissionDeps<T>) {
        this.now = deps.now ?? (() => Date.now())
        this.reserveMb = deps.reserveMb ?? defaultReserveMb(deps.totalMb)
        this.maxWaitMs = deps.maxWaitMs ?? 15 * 60_000
        this.tickMs = deps.tickMs ?? 5_000
        this.logger = deps.logger.child({ component: 'turn-admission' })
    }

    /** Turns waiting right now (logs, tests). */
    get waiting(): number {
        return this.queue.length
    }

    /**
     * True when the turn was held: the caller acks it as accepted and must not
     * write it. False: write it now, as always.
     */
    hold(payload: T): boolean {
        if (payload.background !== true) return false
        if (this.queue.length === 0 && this.hasRoom()) return false
        this.queue.push({ payload, since: this.now() })
        this.maybeReap()
        this.logger.warn(
            {
                agent_id: payload.agent_id,
                request_id: payload.request_id,
                waiting: this.queue.length,
                available_mb: this.deps.availableMb(),
                reserve_mb: this.reserveMb,
            },
            'background turn held: low memory'
        )
        this.ensureTimer()
        return true
    }

    /** One pass: let the head in if there is room or it waited too long. */
    tick(): void {
        const head = this.queue[0]
        if (!head) {
            this.stopTimer()
            return
        }
        const waited = this.now() - head.since
        const overdue = waited >= this.maxWaitMs
        if (!overdue && !this.hasRoom()) {
            this.maybeReap()
            return
        }
        const out = this.deps.write(head.payload)
        if (!out.ok && waited < TurnAdmission.NO_STREAM_GIVE_UP_MS) {
            // The agent went away meanwhile: keep it at the head and try again.
            return
        }
        this.queue.shift()
        const fields = {
            agent_id: head.payload.agent_id,
            request_id: head.payload.request_id,
            waited_ms: waited,
            overdue,
            waiting: this.queue.length,
        }
        if (out.ok) this.logger.info(fields, 'held background turn released')
        else this.logger.error({ ...fields, reason: out.reason }, 'held background turn LOST')
        if (this.queue.length === 0) this.stopTimer()
    }

    stop(): void {
        this.stopTimer()
    }

    private hasRoom(): boolean {
        const mb = this.deps.availableMb()
        return mb === null || mb >= this.reserveMb
    }

    private maybeReap(): void {
        const t = this.now()
        if (t - this.lastReap < TurnAdmission.REAP_EVERY_MS) return
        this.lastReap = t
        try {
            this.deps.reapIdle()
        } catch (err) {
            this.logger.warn(
                { err: err instanceof Error ? err.message : String(err) },
                'reap_idle failed'
            )
        }
    }

    private ensureTimer(): void {
        if (this.timer) return
        this.timer = setInterval(() => this.tick(), this.tickMs)
        this.timer.unref?.()
    }

    private stopTimer(): void {
        if (!this.timer) return
        clearInterval(this.timer)
        this.timer = null
    }
}

/**
 * MemAvailable from /proc/meminfo, in MB: what the kernel can hand out
 * without swapping, cache included. The container sees the host's file.
 * null off Linux or if it can't be read: then nothing is ever held.
 */
export function readMemAvailableMb(read: () => string): number | null {
    try {
        const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(read())
        return m ? Math.floor(Number(m[1]) / 1024) : null
    } catch {
        return null
    }
}
