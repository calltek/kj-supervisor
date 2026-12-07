import { describe, expect, test } from 'bun:test'
import { KJLogger } from '../logger'
import { type HeldInput, TurnAdmission, readMemAvailableMb } from './turn-admission'

function setup(opts: { mb: number | null }) {
    let mb = opts.mb
    let t = 0
    const written: string[] = []
    let reaps = 0
    let streamUp = true
    const adm = new TurnAdmission<HeldInput>({
        availableMb: () => mb,
        totalMb: 8000,
        write: (p) => {
            if (!streamUp) return { ok: false, reason: 'no_stream' }
            written.push(p.request_id)
            return { ok: true }
        },
        reapIdle: () => {
            reaps++
        },
        logger: KJLogger.create('error'),
        now: () => t,
        reserveMb: 1000,
        maxWaitMs: 60_000,
    })
    return {
        adm,
        written,
        reaps: () => reaps,
        setMb: (v: number | null) => {
            mb = v
        },
        advance: (ms: number) => {
            t += ms
        },
        streamDown: () => {
            streamUp = false
        },
    }
}

const bg = (id: string): HeldInput => ({ request_id: id, agent_id: 1, background: true })

describe('TurnAdmission', () => {
    test('lo de una persona entra siempre, aunque no quede memoria', () => {
        const s = setup({ mb: 10 })
        expect(s.adm.hold({ request_id: 'p', agent_id: 1 })).toBe(false)
        s.adm.stop()
    })

    test('lo automático entra si hay memoria', () => {
        const s = setup({ mb: 4000 })
        expect(s.adm.hold(bg('a'))).toBe(false)
    })

    test('con poca memoria espera, pide cerrar sesiones paradas y entra al haber sitio', () => {
        const s = setup({ mb: 500 })
        expect(s.adm.hold(bg('a'))).toBe(true)
        expect(s.reaps()).toBe(1)
        s.adm.tick()
        expect(s.written).toEqual([])
        s.setMb(2000)
        s.adm.tick()
        expect(s.written).toEqual(['a'])
        expect(s.adm.waiting).toBe(0)
    })

    test('en orden: con alguno esperando, el siguiente va detrás aunque haya sitio', () => {
        const s = setup({ mb: 500 })
        s.adm.hold(bg('a'))
        s.setMb(2000)
        expect(s.adm.hold(bg('b'))).toBe(true)
        s.adm.tick()
        s.adm.tick()
        expect(s.written).toEqual(['a', 'b'])
    })

    test('no espera para siempre', () => {
        const s = setup({ mb: 500 })
        s.adm.hold(bg('a'))
        s.advance(60_000)
        s.adm.tick()
        expect(s.written).toEqual(['a'])
    })

    test('si el agente se fue mientras esperaba, sigue en cabeza', () => {
        const s = setup({ mb: 500 })
        s.adm.hold(bg('a'))
        s.streamDown()
        s.setMb(2000)
        s.adm.tick()
        expect(s.adm.waiting).toBe(1)
        s.adm.stop()
    })

    test('memoria desconocida: nunca retiene', () => {
        const s = setup({ mb: null })
        expect(s.adm.hold(bg('a'))).toBe(false)
    })
})

describe('readMemAvailableMb', () => {
    test('lee MemAvailable en MB', () => {
        expect(
            readMemAvailableMb(
                () => 'MemTotal:  7938048 kB\nMemFree:  239616 kB\nMemAvailable:  2524160 kB\n'
            )
        ).toBe(2465)
    })
    test('null si no se puede leer', () => {
        expect(
            readMemAvailableMb(() => {
                throw new Error('ENOENT')
            })
        ).toBeNull()
    })
})
