import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { setClosedNets } from './addresses'

import type { KeychainResolveAck, KeychainSite } from './control-protocol'
import { silentLog } from './log'
import { REDACTED } from './redact'
import { AgentTokenRegistry } from './registry'
import type { ResolveRequest } from './resolver'
import {
    type ExecResult,
    type SshConnectOptions,
    type SshConnection,
    SshClientError,
    answerPrompts,
} from './ssh-client'
import {
    AuthFailures,
    MAX_AUTH_FAILURES,
    SSH_SESSION_PATH,
    createSshSessionHandler,
    parseSessionRequest,
    remotePath,
} from './ssh-session-handler'
import { SshSessions } from './ssh-sessions'
import { ShellBuffer, heldTail, stripAnsi } from './ssh-shell-buffer'

const TOKEN = 'agent-token-42'
const SESSION = '11111111-2222-4333-8444-555555555555'
const PASSWORD = 's3cr3t-Pa55'
const ROOT_PASSWORD = 'r00t-Pa55-xyz'

interface FakeCredential {
    fields: Record<string, string>
    sites: KeychainSite[]
}

function fakeResolve(credentials: Record<string, FakeCredential>) {
    const calls: ResolveRequest[] = []
    const resolve = async (r: ResolveRequest): Promise<KeychainResolveAck> => {
        calls.push(r)
        const cred = credentials[r.credential]
        if (!cred) return { ok: false, code: 'KEYCHAIN_NOT_FOUND', message: 'not assigned' }
        const value = cred.fields[r.field]
        if (value === undefined) return { ok: false, code: 'KEYCHAIN_NO_FIELD', message: 'no' }
        if (!cred.sites.length && r.field !== 'ssh_private_key') {
            return { ok: false, code: 'KEYCHAIN_NO_DESTINATION', message: 'no destination' }
        }
        return { ok: true, value, sites: cred.sites }
    }
    return { resolve, calls }
}

const SERVER: FakeCredential = {
    fields: { host: 'srv.example.com', user: 'deploy', password: PASSWORD },
    sites: [{ host: 'srv.example.com', subdomains: false }],
}
const ROOT: FakeCredential = {
    fields: { password: ROOT_PASSWORD },
    sites: [{ host: 'srv.example.com', subdomains: false }],
}
const OTHER: FakeCredential = {
    fields: { password: 'another-one-77' },
    sites: [{ host: 'elsewhere.example.com', subdomains: false }],
}
const ROUTER: FakeCredential = {
    fields: { host: '192.168.10.1', user: 'admin', password: PASSWORD },
    sites: [{ host: '192.168.10.1', subdomains: false }],
}

const DNS: Record<string, string> = {
    'srv.example.com': '203.0.114.10',
    'elsewhere.example.com': '198.51.101.20',
}

interface FakeConn extends SshConnection {
    commands: { command: string; stdin?: string }[]
    written: string[]
    ended: boolean
}

function setup(
    credentials: Record<string, FakeCredential>,
    exec: (command: string) => Partial<ExecResult> = () => ({ stdout: Buffer.from('ok\n') })
) {
    const registry = new AgentTokenRegistry()
    registry.set(42, TOKEN)
    const { resolve, calls } = fakeResolve(credentials)
    const connects: SshConnectOptions[] = []
    const conns: FakeConn[] = []
    const forwards: { host: string; port: number; closed: boolean; fport: number }[] = []
    let connectError: SshClientError | null = null
    const handle = createSshSessionHandler({
        registry,
        resolve,
        log: silentLog,
        sessions: new SshSessions(),
        failures: new AuthFailures(),
        lookup: async (host) => {
            const address = DNS[host]
            return address ? [{ address, family: 4 }] : []
        },
        forward: async (target) => {
            const f = {
                host: target.host,
                port: target.port,
                closed: false,
                fport: 40_000 + forwards.length,
            }
            forwards.push(f)
            return {
                port: f.fport,
                lastError: () => null,
                close: () => {
                    f.closed = true
                },
            }
        },
        connect: async (options) => {
            connects.push(options)
            if (connectError) throw connectError
            let alive = true
            let onData: (chunk: Buffer) => void = () => {}
            const conn: FakeConn = {
                commands: [],
                written: [],
                ended: false,
                fingerprint: 'SHA256:abc',
                get alive() {
                    return alive
                },
                onClose: () => {},
                end() {
                    alive = false
                    this.ended = true
                },
                async exec(command, o) {
                    conn.commands.push({ command, stdin: o.stdin?.toString('utf8') })
                    return {
                        exit_code: 0,
                        signal: null,
                        stdout: Buffer.alloc(0),
                        stderr: Buffer.alloc(0),
                        truncated: false,
                        timed_out: false,
                        ...exec(command),
                    }
                },
                async shell() {
                    return {
                        write: (data) => {
                            conn.written.push(data)
                            // The server echoes the line back, then prints a prompt.
                            onData(Buffer.from(`${data}$ `))
                        },
                        onData: (listener) => {
                            onData = listener
                        },
                        onClose: () => {},
                        close: () => {},
                    }
                },
            }
            conns.push(conn)
            return conn
        },
    })
    return {
        handle,
        calls,
        connects,
        conns,
        forwards,
        failConnect: (e: SshClientError | null) => {
            connectError = e
        },
    }
}

function post(body: unknown, session = SESSION) {
    return new Request(`http://kc:9890${SSH_SESSION_PATH}`, {
        method: 'POST',
        headers: { 'x-kj-token': TOKEN, 'x-kj-session': session },
        body: JSON.stringify(body),
    })
}

async function error(res: Response): Promise<{ code: string; message: string }> {
    return ((await res.json()) as { error: { code: string; message: string } }).error
}

describe('ssh session: connecting', () => {
    test('connects with the credential’s user and password, to the address checked', async () => {
        const { handle, connects } = setup({ Servidor: SERVER })
        const res = await handle(
            post({ action: 'exec', credential: 'Servidor', command: 'uptime' })
        )
        expect(res.status).toBe(200)
        expect(connects).toHaveLength(1)
        expect(connects[0]).toMatchObject({
            address: '203.0.114.10',
            port: 22,
            host: 'srv.example.com',
            username: 'deploy',
            password: PASSWORD,
        })
    })

    test('with no host field, the only destination is the server; two or a wildcard are not', async () => {
        const fields = { user: 'deploy', password: PASSWORD }
        const { handle, connects } = setup({
            One: { fields, sites: [{ host: 'srv.example.com', subdomains: false }] },
            Two: { fields, sites: [...SERVER.sites, ...OTHER.sites] },
            Wild: { fields, sites: [{ host: 'example.com', subdomains: true }] },
        })
        await handle(post({ action: 'exec', credential: 'One', command: 'id' }))
        expect(connects[0]).toMatchObject({ host: 'srv.example.com', password: PASSWORD })
        for (const credential of ['Two', 'Wild']) {
            const res = await handle(post({ action: 'exec', credential, command: 'id' }))
            expect((await error(res)).message).toContain('--host')
        }
        expect(connects).toHaveLength(1)
    })

    test('the connection lasts: the next command reuses it, and asks the backend again', async () => {
        const { handle, connects, calls } = setup({ Servidor: SERVER })
        const body = { action: 'exec', credential: 'Servidor', command: 'uptime' }
        await handle(post(body))
        const before = calls.length
        const res = await handle(post(body))
        expect(((await res.json()) as { reused: boolean }).reused).toBe(true)
        expect(connects).toHaveLength(1)
        expect(calls.length).toBeGreaterThan(before)
    })

    test('a session is not found by another conversation of the same agent', async () => {
        const { handle, connects } = setup({ Servidor: SERVER })
        const body = { action: 'exec', credential: 'Servidor', command: 'uptime' }
        await handle(post(body))
        await handle(post(body, 'aaaaaaaa-2222-4333-8444-555555555555'))
        expect(connects).toHaveLength(2)
    })

    test('the password does not go to a host that is not a destination of the credential', async () => {
        const { handle, connects } = setup({ Servidor: SERVER })
        const res = await handle(
            post({
                action: 'exec',
                credential: 'Servidor',
                host: 'elsewhere.example.com',
                command: 'id',
            })
        )
        expect((await error(res)).code).toBe('KEYCHAIN_WRONG_SITE')
        expect(connects).toHaveLength(0)
    })

    test('nor to another port of its host', async () => {
        const { handle, connects } = setup({ Servidor: SERVER })
        const res = await handle(
            post({ action: 'exec', credential: 'Servidor', port: 2222, command: 'id' })
        )
        expect((await error(res)).code).toBe('KEYCHAIN_WRONG_SITE')
        expect(connects).toHaveLength(0)
    })

    test('a server that keeps refusing the password is left alone before the account locks', async () => {
        const { handle, connects, failConnect } = setup({ Servidor: SERVER })
        failConnect(new SshClientError('auth', 'no'))
        for (let i = 0; i < MAX_AUTH_FAILURES; i++) {
            await handle(post({ action: 'exec', credential: 'Servidor', command: 'id' }))
        }
        const res = await handle(post({ action: 'exec', credential: 'Servidor', command: 'id' }))
        expect((await error(res)).code).toBe('KEYCHAIN_RATE_LIMITED')
        expect(connects).toHaveLength(MAX_AUTH_FAILURES)
    })
})

describe('ssh session: what comes back', () => {
    test('the password is hidden from the output, wherever it shows', async () => {
        const { handle } = setup({ Servidor: SERVER }, () => ({
            stdout: Buffer.from(`user=deploy pass=${PASSWORD}\n`),
            stderr: Buffer.from(`bad ${Buffer.from(PASSWORD).toString('base64')}`),
        }))
        const body = (await (
            await handle(post({ action: 'exec', credential: 'Servidor', command: 'env' }))
        ).json()) as { stdout: string; stderr: string }
        expect(body.stdout).toBe(`user=deploy pass=${REDACTED}\n`)
        expect(body.stderr).not.toContain(Buffer.from(PASSWORD).toString('base64'))
    })

    test('a reference in the command is filled in the server only, and hidden in the answer', async () => {
        const { handle, conns } = setup({ Servidor: SERVER, Root: ROOT }, (command) => ({
            stdout: Buffer.from(`echoed: ${command}`),
        }))
        const res = await handle(
            post({
                action: 'exec',
                credential: 'Servidor',
                command: "printf '%s\\n' '{{kj:Root.password}}' | sudo -S id",
            })
        )
        const body = (await res.json()) as { stdout: string }
        expect(conns[0]?.commands[0]?.command).toContain(ROOT_PASSWORD)
        expect(body.stdout).not.toContain(ROOT_PASSWORD)
        expect(body.stdout).toContain(REDACTED)
    })

    test('a reference to a credential that is not for this server is refused, and nothing runs', async () => {
        const { handle, conns } = setup({ Servidor: SERVER, Otra: OTHER })
        const res = await handle(
            post({ action: 'exec', credential: 'Servidor', command: 'echo {{kj:Otra.password}}' })
        )
        expect((await error(res)).code).toBe('KEYCHAIN_WRONG_SITE')
        expect(conns[0]?.commands ?? []).toHaveLength(0)
    })

    test('files go as commands: put writes with the mode, get hides what it reads', async () => {
        const { handle, conns } = setup({ Servidor: SERVER }, (command) =>
            command.startsWith('cat ') && !command.startsWith('cat >')
                ? { stdout: Buffer.from(`token=${PASSWORD}`) }
                : {}
        )
        const put = await handle(
            post({
                action: 'put',
                credential: 'Servidor',
                path: "/tmp/it's.txt",
                content_base64: Buffer.from('hola').toString('base64'),
                mode: '600',
            })
        )
        expect(put.status).toBe(200)
        expect(conns[0]?.commands[0]).toMatchObject({
            command: "cat > '/tmp/it'\\''s.txt' && chmod 600 '/tmp/it'\\''s.txt'",
            stdin: 'hola',
        })
        const get = await handle(
            post({ action: 'get', credential: 'Servidor', path: '/etc/app.env' })
        )
        const body = (await get.json()) as { content_base64: string }
        expect(Buffer.from(body.content_base64, 'base64').toString()).toBe(`token=${REDACTED}`)
    })

    test('an interactive shell lasts between calls and hides what the server echoes', async () => {
        const { handle, conns } = setup({ Servidor: SERVER, Root: ROOT })
        const send = (text: string) =>
            handle(
                post({ action: 'shell', credential: 'Servidor', text, idle_ms: 100, timeout_s: 2 })
            ).then((r) => r.json() as Promise<{ output: string }>)
        const first = await send('ls')
        expect(first.output).toContain('ls')
        const second = await send('{{kj:Root.password}}')
        expect(conns[0]?.written).toEqual(['ls\n', `${ROOT_PASSWORD}\n`])
        expect(second.output).not.toContain(ROOT_PASSWORD)
        expect(second.output).toContain(REDACTED)
    })
})

describe('ssh session: through the agent’s VPN', () => {
    // As the supervisor tells kj-keychain once connected: the host's own networks are closed, a LAN is not.
    beforeAll(() => setClosedNets([]))
    afterAll(() => setClosedNets(null))

    test('opens the forward to the host and speaks SSH over its loopback port', async () => {
        const { handle, connects, forwards } = setup({ Router: ROUTER })
        const res = await handle(
            post({ action: 'exec', credential: 'Router', via: 'vpn', command: 'uname -a' })
        )
        expect(res.status).toBe(200)
        expect(forwards[0]).toMatchObject({ host: '192.168.10.1', port: 22 })
        expect(connects[0]).toMatchObject({
            address: '127.0.0.1',
            port: 40_000,
            host: '192.168.10.1',
            host_port: 22,
        })
    })

    test('a public address is not reachable that way, and the forward is never asked', async () => {
        const { handle, forwards } = setup({ Servidor: SERVER })
        const res = await handle(
            post({ action: 'exec', credential: 'Servidor', via: 'vpn', command: 'id' })
        )
        expect((await error(res)).code).toBe('KEYCHAIN_NOT_TAILNET')
        expect(forwards).toHaveLength(0)
    })

    test('closing the session closes the forward too', async () => {
        const { handle, forwards, conns } = setup({ Router: ROUTER })
        const base = { credential: 'Router', via: 'vpn' }
        await handle(post({ ...base, action: 'open' }))
        await handle(post({ ...base, action: 'close' }))
        expect(forwards[0]?.closed).toBe(true)
        expect(conns[0]?.ended).toBe(true)
    })
})

describe('ssh session: the request', () => {
    test('a password in the body is refused', () => {
        expect(() =>
            parseSessionRequest({ action: 'exec', credential: 'x', command: 'id', password: 'p' })
        ).toThrow()
    })

    test('paths are quoted for the remote shell, except a leading ~', () => {
        expect(remotePath("/a b/it's")).toBe("'/a b/it'\\''s'")
        expect(remotePath('~/x y')).toBe(`"$HOME"/'x y'`)
        expect(remotePath('~')).toBe('"$HOME"')
    })

    test('only a prompt for the password is answered with it', () => {
        expect(answerPrompts([{ prompt: 'Password: ' }], 'p')).toEqual(['p'])
        expect(answerPrompts([{ prompt: 'Verification code: ' }], 'p')).toBeNull()
        expect(answerPrompts([{ prompt: 'Contraseña:' }, { prompt: 'Token' }], 'p')).toBeNull()
    })
})

describe('shell output', () => {
    test('a secret cut between two chunks is never shown in halves', () => {
        const buffer = new ShellBuffer()
        const variants = [PASSWORD]
        buffer.push(Buffer.from(`login ok ${PASSWORD.slice(0, 5)}`))
        const first = buffer.take(variants, true)
        expect(first).toBe('login ok ')
        buffer.push(Buffer.from(`${PASSWORD.slice(5)} done`))
        expect(buffer.take(variants, true)).toBe(`${REDACTED} done`)
    })

    test('what looks like the start of a secret is let go when the shell closes', () => {
        const buffer = new ShellBuffer()
        buffer.push(Buffer.from('end s3c'))
        expect(buffer.take([PASSWORD], true)).toBe('end ')
        buffer.close()
        expect(buffer.take([PASSWORD], true)).toBe('s3c')
    })

    test('terminal escapes are dropped unless asked for', () => {
        expect(stripAnsi('\u001b[32mok\u001b[0m\r\n')).toBe('ok\n')
        expect(heldTail('abc', ['abcd'])).toBe(3)
    })
})
