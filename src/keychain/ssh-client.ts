/**
 * An SSH connection opened by kj-keychain itself, that stays open: commands,
 * file transfers (as commands: they work where there is no SFTP, as on a
 * router) and an interactive shell go through it. Like `ssh-tunnel.ts`, the
 * transport is ours end to end, so the agent cannot stand in for the server and
 * catch the password; unlike it, it authenticates with a password too.
 *
 * Password: the `password` method, and `keyboard-interactive` for servers that
 * only offer that — answering only prompts that ask for a password. A prompt for
 * anything else (a code, a token) stops there: kj-keychain has nothing to answer.
 *
 * Host keys are remembered in memory per `host:port` (trust on first use), or
 * checked against a fingerprint the credential carries.
 */

import { createHash } from 'node:crypto'

import { Client, type ClientChannel } from 'ssh2'

import type { SshKey } from './ssh-keys'
import { type KnownHosts, KeyAgent, knownHosts } from './ssh-tunnel'

export const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024

export type SshFailure =
    | 'auth'
    | 'prompt'
    | 'unreachable'
    | 'timeout'
    | 'host_key'
    | 'pinned'
    | 'channel'
    | 'closed'

export class SshClientError extends Error {
    constructor(
        readonly reason: SshFailure,
        message: string
    ) {
        super(message)
    }
}

export interface SshConnectOptions {
    /** Where to connect: an address already checked, or the loopback end of a VPN forward. */
    address: string
    port: number
    /** The name the server was asked by, and its port: host keys are remembered by them. */
    host: string
    host_port: number
    username: string
    password?: string
    key?: SshKey
    /** `SHA256:…` as `ssh-keygen -l` prints it, when the credential pins the server. */
    pinned_fingerprint?: string | null
    timeout_ms: number
    known_hosts?: KnownHosts
}

export interface ExecOptions {
    stdin?: Buffer
    tty?: boolean
    timeout_ms: number
    max_bytes?: number
}

export interface ExecResult {
    exit_code: number | null
    signal: string | null
    stdout: Buffer
    stderr: Buffer
    truncated: boolean
    timed_out: boolean
}

export interface SshShell {
    write(data: string): void
    onData(listener: (chunk: Buffer) => void): void
    onClose(listener: () => void): void
    close(): void
}

export interface SshConnection {
    /** The server's host key, as `ssh-keygen -l` prints it. */
    readonly fingerprint: string
    readonly alive: boolean
    exec(command: string, options: ExecOptions): Promise<ExecResult>
    shell(): Promise<SshShell>
    onClose(listener: () => void): void
    end(): void
}

export type ConnectSsh = (options: SshConnectOptions) => Promise<SshConnection>

/** `SHA256:<base64 without padding>` of a host key blob. */
export function fingerprintOf(blob: Buffer): string {
    return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
}

const PASSWORD_PROMPT = /pass(?:word|phrase)?\b|contrase|clave\b/i

/** The answers to a keyboard-interactive round, or null if one prompt asks for something else. */
export function answerPrompts(prompts: { prompt: string }[], password: string): string[] | null {
    const answers: string[] = []
    for (const p of prompts) {
        if (!PASSWORD_PROMPT.test(p.prompt)) return null
        answers.push(password)
    }
    return answers
}

export const connectSsh: ConnectSsh = (o) =>
    new Promise<SshConnection>((resolve, reject) => {
        const client = new Client()
        let settled = false
        let hostKeyProblem: 'changed' | 'pinned' | null = null
        let otherPrompt = false
        let fingerprint = ''
        let alive = false
        const closeListeners: (() => void)[] = []

        const fail = (error: SshClientError) => {
            if (settled) return
            settled = true
            client.end()
            reject(error)
        }
        client.on('error', (error: Error & { level?: string; code?: string }) => {
            if (settled) return
            if (hostKeyProblem === 'pinned') {
                fail(
                    new SshClientError(
                        'pinned',
                        'la clave del servidor SSH no es la que fija la credencial'
                    )
                )
            } else if (hostKeyProblem === 'changed') {
                fail(new SshClientError('host_key', 'la clave del servidor SSH ha cambiado'))
            } else if (error.level === 'client-authentication') {
                fail(
                    otherPrompt
                        ? new SshClientError(
                              'prompt',
                              'el servidor pide algo más que la contraseña (un código, por ejemplo), y eso Kujira todavía no lo sabe contestar'
                          )
                        : new SshClientError(
                              'auth',
                              'el servidor SSH no ha aceptado el usuario y la contraseña'
                          )
                )
            } else if (error.level === 'client-timeout') {
                fail(new SshClientError('timeout', 'el servidor SSH no contesta'))
            } else {
                fail(new SshClientError('unreachable', error.code ?? 'conexión fallida'))
            }
        })
        client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
            if (o.password === undefined) return finish([])
            const answers = answerPrompts(prompts, o.password)
            if (answers === null) {
                otherPrompt = true
                return finish([])
            }
            finish(answers)
        })
        client.on('ready', () => {
            if (settled) {
                client.end()
                return
            }
            settled = true
            alive = true
            resolve(
                wrap(
                    client,
                    () => fingerprint,
                    () => alive,
                    closeListeners
                )
            )
        })
        client.on('close', () => {
            alive = false
            if (!settled) {
                fail(new SshClientError('unreachable', 'el servidor SSH ha cerrado la conexión'))
                return
            }
            for (const listener of closeListeners.splice(0)) listener()
        })
        client.connect({
            host: o.address,
            port: o.port,
            username: o.username,
            ...(o.password !== undefined ? { password: o.password, tryKeyboard: true } : {}),
            ...(o.key ? { agent: new KeyAgent(o.key) } : {}),
            readyTimeout: o.timeout_ms,
            keepaliveInterval: 30_000,
            keepaliveCountMax: 3,
            hostVerifier: (blob: Buffer) => {
                fingerprint = fingerprintOf(blob)
                if (o.pinned_fingerprint) {
                    const wanted = o.pinned_fingerprint.trim().replace(/^SHA256:/i, '')
                    if (wanted !== fingerprint.slice('SHA256:'.length)) {
                        hostKeyProblem = 'pinned'
                        return false
                    }
                    return true
                }
                const ok = (o.known_hosts ?? knownHosts).check(`${o.host}:${o.host_port}`, blob)
                if (!ok) hostKeyProblem = 'changed'
                return ok
            },
        })
    })

function wrap(
    client: Client,
    fingerprint: () => string,
    alive: () => boolean,
    closeListeners: (() => void)[]
): SshConnection {
    return {
        get fingerprint() {
            return fingerprint()
        },
        get alive() {
            return alive()
        },
        onClose: (listener) => {
            if (!alive()) listener()
            else closeListeners.push(listener)
        },
        end: () => client.end(),
        exec: (command, options) =>
            new Promise<ExecResult>((resolve, reject) => {
                if (!alive())
                    return reject(
                        new SshClientError('closed', 'la conexión SSH ya no está abierta')
                    )
                const channelOptions = options.tty
                    ? { pty: { term: 'xterm', cols: 200, rows: 50 } }
                    : {}
                client.exec(command, channelOptions, (err, stream) => {
                    if (err) {
                        reject(
                            new SshClientError(
                                'channel',
                                'el servidor SSH no deja abrir un comando'
                            )
                        )
                        return
                    }
                    const max = options.max_bytes ?? MAX_EXEC_OUTPUT_BYTES
                    const out = collector(max)
                    const errs = collector(max)
                    let exit_code: number | null = null
                    let signal: string | null = null
                    let timed_out = false
                    stream.on('data', (chunk: Buffer) => out.add(chunk))
                    stream.stderr.on('data', (chunk: Buffer) => errs.add(chunk))
                    stream.on('exit', (code: number | null, sig?: string) => {
                        exit_code = typeof code === 'number' ? code : null
                        signal = sig ?? null
                    })
                    const timer = setTimeout(() => {
                        timed_out = true
                        try {
                            stream.signal('KILL')
                        } catch {}
                        stream.close()
                    }, options.timeout_ms)
                    stream.on('close', () => {
                        clearTimeout(timer)
                        resolve({
                            exit_code,
                            signal,
                            stdout: out.done(),
                            stderr: errs.done(),
                            truncated: out.truncated || errs.truncated,
                            timed_out,
                        })
                    })
                    stream.on('error', () => {})
                    if (options.stdin?.length) stream.end(options.stdin)
                    else stream.end()
                })
            }),
        shell: () =>
            new Promise<SshShell>((resolve, reject) => {
                if (!alive())
                    return reject(
                        new SshClientError('closed', 'la conexión SSH ya no está abierta')
                    )
                client.shell(
                    { term: 'xterm', cols: 200, rows: 50 },
                    (err, stream: ClientChannel) => {
                        if (err) {
                            reject(
                                new SshClientError(
                                    'channel',
                                    'el servidor SSH no deja abrir una shell'
                                )
                            )
                            return
                        }
                        stream.on('error', () => {})
                        resolve({
                            write: (data) => {
                                stream.write(data)
                            },
                            onData: (listener) => {
                                stream.on('data', listener)
                                stream.stderr.on('data', listener)
                            },
                            onClose: (listener) => {
                                stream.on('close', listener)
                            },
                            close: () => {
                                stream.close()
                            },
                        })
                    }
                )
            }),
    }
}

function collector(max: number) {
    const chunks: Buffer[] = []
    let size = 0
    return {
        truncated: false,
        add(chunk: Buffer) {
            if (size >= max) {
                this.truncated = true
                return
            }
            const room = max - size
            const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
            if (piece.length < chunk.length) this.truncated = true
            chunks.push(piece)
            size += piece.length
        },
        done: () => Buffer.concat(chunks),
    }
}
