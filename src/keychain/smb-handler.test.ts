import { describe, expect, test } from 'bun:test'

import type { KeychainResolveAck, KeychainSite } from './control-protocol'
import { silentLog } from './log'
import { AgentTokenRegistry } from './registry'
import type { ResolveRequest } from './resolver'
import {
    type RunSmbClient,
    SMB_PATH,
    cleanPath,
    createSmbHandler,
    parseListing,
    smbFailure,
} from './smb-handler'

const TOKEN = 'agent-token-42'
const SESSION = '11111111-2222-4333-8444-555555555555'
const PASSWORD = 'N4s-s3cr3t!'

const NAS: { fields: Record<string, string>; sites: KeychainSite[] } = {
    fields: { host: 'nas.example.com', user: 'comercial2', password: PASSWORD },
    sites: [{ host: 'nas.example.com', subdomains: false }],
}

function setup(run: RunSmbClient) {
    const registry = new AgentTokenRegistry()
    registry.set(42, TOKEN)
    const resolve = async (r: ResolveRequest): Promise<KeychainResolveAck> => {
        if (r.credential !== 'SMB - NAS')
            return { ok: false, code: 'KEYCHAIN_NOT_FOUND', message: 'no' }
        const value = NAS.fields[r.field]
        if (value === undefined) return { ok: false, code: 'KEYCHAIN_NO_FIELD', message: 'no' }
        return { ok: true, value, sites: NAS.sites }
    }
    return createSmbHandler({
        registry,
        resolve,
        log: silentLog,
        lookup: async () => [{ address: '203.0.114.30', family: 4 }],
        run,
    })
}

const post = (body: unknown) =>
    new Request(`http://kc:9890${SMB_PATH}`, {
        method: 'POST',
        headers: { 'x-kj-token': TOKEN, 'x-kj-session': SESSION },
        body: JSON.stringify(body),
    })

describe('POST /smb', () => {
    test('la contraseña va en el entorno de smbclient, nunca en sus argumentos', async () => {
        const seen: { args: string[]; env: Record<string, string> }[] = []
        const handle = setup(async (args, env) => {
            seen.push({ args, env })
            return {
                code: 0,
                stdout: '  comercial                           D        0  Mon Dec  1 10:00:00 2026\n',
                stderr: '',
                timedOut: false,
            }
        })
        const res = await handle(
            post({ credential: 'SMB - NAS', action: 'ls', share: 'departamentos' })
        )
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({
            ok: true,
            entries: [{ name: 'comercial', dir: true }],
        })
        expect(seen[0]?.env.PASSWD).toBe(PASSWORD)
        expect(seen[0]?.args.join(' ')).not.toContain(PASSWORD)
        expect(seen[0]?.args).toContain('203.0.114.30')
    })

    test('un servidor que no es destino de la credencial no recibe nada', async () => {
        let ran = false
        const handle = setup(async () => {
            ran = true
            return { code: 0, stdout: '', stderr: '', timedOut: false }
        })
        const res = await handle(
            post({ credential: 'SMB - NAS', action: 'ls', share: 'x', host: 'evil.example.com' })
        )
        expect(res.status).toBe(403)
        expect(ran).toBe(false)
    })

    test('un fallo de smbclient vuelve sin la contraseña', async () => {
        const handle = setup(async () => ({
            code: 1,
            stdout: '',
            stderr: `tree connect failed: weird ${PASSWORD}`,
            timedOut: false,
        }))
        const res = await handle(post({ credential: 'SMB - NAS', action: 'ls', share: 'x' }))
        expect(await res.text()).not.toContain(PASSWORD)
    })
})

describe('rutas y estados', () => {
    test('una ruta no puede colar otro comando de smbclient', () => {
        expect(cleanPath('a/b\\c.txt')).toBe('a/b/c.txt')
        for (const bad of ['../etc', 'a";!sh', 'x;get y', '!ls', 'a/*.txt'])
            expect(() => cleanPath(bad)).toThrow()
    })

    test('los estados de Windows se traducen', () => {
        expect(smbFailure('session setup failed: NT_STATUS_LOGON_FAILURE')?.code).toBe(
            'KEYCHAIN_SMB_AUTH_FAILED'
        )
        expect(smbFailure('NT_STATUS_BAD_NETWORK_NAME')?.code).toBe('KEYCHAIN_SMB_FAILED')
        expect(smbFailure('all good')).toBeNull()
    })

    test('ls ignora . y ..', () => {
        const out = parseListing(
            '  .                                   D        0  Mon Dec  1 10:00:00 2026\n' +
                '  informe.pdf                         A    12345  Tue Dec  2 09:30:00 2026\n'
        )
        expect(out).toEqual([
            { name: 'informe.pdf', dir: false, size: 12345, modified: 'Tue Dec  2 09:30:00 2026' },
        ])
    })
})
