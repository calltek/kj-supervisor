/**
 * Owns the per-agent attach-stream pipeline. Each live container has
 * an `AgentStream` here: an attach duplex from dockerode, a
 * demultiplexed stdout that feeds an NDJSON parser, and a writable
 * stdin used by `agent:input`.
 *
 * Lifecycle:
 *   - `attach(agent_id, container_id, session_id)` opens the docker
 *     attach and starts forwarding output as supervisor → control
 *     pushes.
 *   - `write(agent_id, message)` wraps a user message into Claude
 *     Code's stream-json input shape and writes it to stdin.
 *   - `detach(agent_id)` stops forwarding and releases the duplex.
 *
 * Stdout/stderr are demultiplexed by dockerode. stderr is logged
 * locally (it carries our wrapper's pino lines from the container's
 * main.ts) and never forwarded — the operator only wants the
 * stream-json content.
 */

import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'

import type { KJDocker } from '../docker/client/client'
import type { KJLogger } from '../logger'
import type {
    AgentInputPayload,
    AgentInterruptPayload,
    AgentMetricsReport,
    AgentWarmupPayload,
} from '../protocol'
import {
    isMcpEnvelope,
    type McpDispatcher,
    type McpEnvelope,
    type McpTarget,
} from './mcp-dispatcher'
import { classifyStreamEvent, type ClassifierContext } from './stream-classifier'
import { NDJSONStreamParser } from './stream-parser'
import { type BrowserRelay, isBrowserLine } from './browser-relay'
import { type ExecDispatcher, isExecRequest } from './exec-dispatcher'

/**
 * Model provider per conversation: the environment the wrapper applies to ONE
 * conversation's claude process (endpoint, API key, model mapping…). A `null`
 * value unsets that variable for the conversation.
 *
 * Local stand-ins until the control ships these fields: `protocol.ts` is pulled
 * from PRODUCTION at build time (CLAUDE.md §5), so a type the backend hasn't
 * deployed yet doesn't exist here, and naming it would turn CI red. Drop them
 * for the protocol's own types once `session_env` (on `AgentInputPayload` and
 * `AgentWarmupPayload`) and `AgentMetricsReport.conversation_id` arrive with it.
 */
type SessionEnv = Record<string, string | null>
type AgentInputWithSessionEnv = AgentInputPayload & { session_env?: SessionEnv }
type AgentWarmupWithSessionEnv = AgentWarmupPayload & { session_env?: SessionEnv }
type AgentMetricsWithConversation = AgentMetricsReport & { conversation_id?: number }
/** Same stand-in for `fork_from` on `AgentInputPayload`, until the control ships it. */
type AgentInputWithFork = AgentInputPayload & {
    fork_from?: { session_id: string; message_uuid: string }
}

/** Same stand-in for `reply_suggestions` on `AgentInputPayload`, until the control ships it. */
type AgentInputWithReplySuggestions = AgentInputPayload & { reply_suggestions?: boolean }

export interface AgentStreamClient {
    push(event: string, payload: unknown): void
}

interface AgentStream {
    agent_id: number
    container_id: string
    session_id: string
    stream: NodeJS.ReadWriteStream
    seq: number
    /**
     * Phase B routing table. Maps the conversation's `session_id`
     * (UUID, the same one claude uses for `--resume`) to its
     * `conversation_id` (the BD primary key). Populated when the
     * supervisor receives `agent:input` so it can stamp `agent:output`
     * envelopes with the correct conversation_id when they come back
     * from the container.
     */
    conversation_id_by_session: Map<string, number>
    /**
     * Sibling routing table for the kj-mcp `user_*` tools: maps the
     * conversation's session_id to the Contact.id the operator-gateway
     * resolved when dispatching `agent:input`. The McpDispatcher reads
     * the latest contact_id touched by the most recent input to stamp
     * outbound `mcp:request` payloads.
     */
    contact_id_by_session: Map<string, number>
    /**
     * Last conversation session the supervisor wrote to this stream.
     *
     * @deprecated LEGACY heuristic — do NOT use as the source of truth for
     * routing MCP calls (KUJI-84). Resolving an MCP call's target from this
     * field is what leaked attachments across parallel conversations. It is
     * kept ONLY as a best-effort fallback in `resolveTarget` for old agent
     * images that don't stamp `conversation_session_id` on the envelope.
     * Current images always carry the calling session — route by that.
     */
    last_active_session_id: string | null
    /**
     * The turn running in each conversation session (kj-app
     * `docs/acceso-al-equipo.md` §3.6). Opened by an input that finds the
     * session idle, joined by any input that lands mid-turn, closed by that
     * session's `result`. Every MCP call of the session carries it, so the
     * control knows which inputs opened the turn. In memory on purpose: after a
     * restart the turn in flight is lost, and a call without a turn is simply
     * not sealed.
     */
    turn_by_session: Map<string, OpenTurn>
}

/** A turn in flight: its id and every `agent:input` it has absorbed. */
interface OpenTurn {
    id: string
    request_ids: string[]
    /**
     * How many of `request_ids` the running turn has already taken in. The one
     * that opened it counts; one that landed mid-turn counts from the next tool
     * result on, because Claude Code reads what is queued each time a tool
     * returns. At the `result`, only what lies beyond this carries over.
     */
    absorbed: number
}

/** Past this many inputs a turn stops recording them, and so stops counting as sealed. */
const MAX_TURN_INPUTS = 50

/** A tool came back to the agent itself (not to a subagent it launched). */
function isToolResultEvent(event: Record<string, unknown>): boolean {
    if (event.type !== 'user' || event.parent_tool_use_id) return false
    const content = (event.message as { content?: unknown } | undefined)?.content
    return (
        Array.isArray(content) &&
        content.some((c) => (c as { type?: unknown } | null)?.type === 'tool_result')
    )
}

export interface AgentStreamManagerDeps {
    docker: KJDocker
    client: AgentStreamClient
    logger: KJLogger
    /**
     * Optional: receives MCP envelopes the container emits on its
     * stdout. When absent (e.g. older test setups), MCP lines are
     * dropped silently — the wrapper just stops talking to the MCP
     * subprocess.
     */
    mcp?: McpDispatcher
    /** Starts isolated conversations with their own uid (kj-agent-base, no root). */
    exec?: ExecDispatcher
    /** A person's web browser in the agent: its actions (browser-relay.ts). */
    browser?: BrowserRelay
    /**
     * kj-keychain: learns the agent's token from the container env on every
     * attach — spawn, re-attach after a restart of ours, and recreate on a new
     * image (which keeps the env) all come through here.
     */
    keychain?: { adopt(agent_id: number, container_id: string): Promise<void> }
}

export class AgentStreamManager {
    private readonly docker: KJDocker
    private readonly client: AgentStreamClient
    private readonly logger: KJLogger
    private readonly streams = new Map<number, AgentStream>()
    /**
     * Enganches en curso. El spawn, el sync y el vigilante de eventos pueden
     * pedir el mismo a la vez (un reinicio de Docker y el `agent:spawn` del
     * keep-alive llegan casi juntos): sin esto, los dos pasan el `has()` y el
     * contenedor acaba con dos attach.
     */
    private readonly attaching = new Map<number, Promise<void>>()
    private readonly mcp?: McpDispatcher
    private readonly exec?: ExecDispatcher
    private readonly browser?: BrowserRelay
    private readonly keychain?: AgentStreamManagerDeps['keychain']

    constructor(deps: AgentStreamManagerDeps) {
        this.keychain = deps.keychain
        this.docker = deps.docker
        this.client = deps.client
        this.logger = deps.logger.child({ component: 'agent-stream' })
        this.mcp = deps.mcp
        this.exec = deps.exec
        this.browser = deps.browser
    }

    /**
     * #529 — la generación de credenciales horneada en el contenedor.
     *
     * `KJ_CREDENTIALS_EPOCH` es la fecha del último cambio de credenciales del
     * agente en milisegundos (`0` = nunca se tocaron), y el control la mete en
     * el entorno al crear el contenedor, al lado del propio token. Se la
     * devolvemos en cada aviso de fallo para que pueda distinguir el contenedor
     * que lleva las credenciales de ahora del que se está muriendo con las de
     * antes.
     *
     * Devuelve `undefined` —y no un 0, que significaría «nunca se tocaron»—
     * cuando no hay forma de saberlo: contenedor anterior a esto, o un inspect
     * que falla. Ahí el control no descarta nada.
     */
    private async readCredentialsEpoch(
        container_id: string,
        log: KJLogger
    ): Promise<number | undefined> {
        let env: string[]
        try {
            const info = await this.docker.inspect(container_id)
            env = info?.Config?.Env ?? []
        } catch (err) {
            log.warn(
                { err: err instanceof Error ? err.message : String(err) },
                'could not read KJ_CREDENTIALS_EPOCH — stale-generation filtering off for this container'
            )
            return undefined
        }
        const PREFIX = 'KJ_CREDENTIALS_EPOCH='
        const entry = env.find((e) => e.startsWith(PREFIX))
        if (!entry) return undefined
        // Las CUATRO condiciones de abajo son, a propósito, las mismas que
        // `readReportedEpoch` en `kj-backend`
        // (`src/modules/agent-gateway/turn-failure.helper.ts`). Si tocas una,
        // toca la otra: el control descarta en silencio lo que no las cumpla,
        // así que una divergencia apaga el filtro entero sin que nada falle —
        // todo seguiría yendo, nada se descartaría, y nada lo diría.
        //
        // Empezando por `Number(...)`: esto es una variable de entorno, o sea
        // una CADENA, y allí se exige un número. Reenviar `"1700000000000"` tal
        // cual es justo esa divergencia.
        const raw = Number(entry.slice(PREFIX.length))
        // El tope es el mayor milisegundo que cabe en un `Date` (±8.64e15, el
        // límite de ECMAScript): una generación ES una fecha, así que lo que no
        // cabe en una no es una generación. Sin él, un valor en nanosegundos
        // pasaba las otras condiciones y al otro lado acababa siendo un Date
        // inválido dentro de una consulta, que se caía entera y en silencio.
        return Number.isInteger(raw) && raw >= 0 && raw <= 8.64e15 ? raw : undefined
    }

    /**
     * Resolve the destination (conversation_id + contact_id) an MCP call
     * belongs to (KUJI-84).
     *
     * - With a `conversation_session_id` (current agent images stamp it
     *   on the envelope from their per-session kj-mcp URL): look it up in
     *   THIS conversation's routing tables. This is the fix — the call is
     *   bound to the conversation that actually made it, so a parallel
     *   conversation's attachment can never leak into another's thread.
     * - Without one (older images): fall back to `last_active_session_id`,
     *   the legacy best-effort heuristic (the last person who wrote).
     *
     * Returns `{}` when nothing is known yet (e.g. a boot-prompt tool
     * call before any input primed the stream). The backend then errors
     * with MCP_INVALID_ARGS / MCP_CONTACT_REQUIRED as it did before.
     */
    resolveTarget(
        agent_id: number,
        conversation_session_id: string | undefined,
        session_verified = false
    ): McpTarget {
        const entry = this.streams.get(agent_id)
        if (!entry) return {}
        // KUJI-84: prefer the session the CALL carried. Only fall back to the
        // legacy last-active heuristic for old agent images that don't stamp
        // it. That fallback is exactly what leaked attachments across parallel
        // conversations, so when we take it AND more than one conversation is
        // active we log a warning — a current image should never land here,
        // and a silent fallback in a data-leak path must stay observable.
        let session: string | null | undefined = conversation_session_id
        if (!session) {
            if (entry.contact_id_by_session.size > 1) {
                this.logger.warn(
                    {
                        agent_id,
                        active_sessions: entry.contact_id_by_session.size,
                        fallback_session: entry.last_active_session_id,
                    },
                    'mcp request without conversation_session_id while multiple ' +
                        'conversations are active — falling back to last-active ' +
                        'heuristic (KUJI-84). Update the agent image to stop guessing.'
                )
            }
            session = entry.last_active_session_id
        }
        if (!session) return {}
        // The turn only for a call whose session kj-mcp checked against the
        // calling process (session_verified): the URL alone is a uuid any
        // process in the container can send, and the turn decides whether a
        // tool may use the person's computer. Never for a guessed session
        // (the legacy fallback above) either: it would borrow another
        // conversation's turn.
        const turn =
            conversation_session_id && session_verified
                ? entry.turn_by_session.get(conversation_session_id)
                : undefined
        return {
            conversation_id: entry.conversation_id_by_session.get(session),
            contact_id: entry.contact_id_by_session.get(session),
            ...(turn && turn.request_ids.length <= MAX_TURN_INPUTS
                ? { turn_id: turn.id, turn_request_ids: [...turn.request_ids] }
                : {}),
        }
    }

    /**
     * kj-keychain: the turn of a session, or null when this agent's stream
     * doesn't know the session (another agent's, a made-up one, or one with no
     * input since we restarted) — then nothing goes to the control.
     *
     * Verified like an MCP call whose session kj-mcp checked: the launcher
     * matched the calling process to the session (peer-session.ts) before
     * kj-keychain got the request, and only the launcher holds the token.
     * Never the legacy last-active fallback: the session must be named.
     */
    keychainTarget(
        agent_id: number,
        conversation_session_id: string
    ): { turn_id?: string; turn_request_ids?: string[] } | null {
        const entry = this.streams.get(agent_id)
        if (!entry || !conversation_session_id) return null
        const known =
            entry.conversation_id_by_session.has(conversation_session_id) ||
            entry.contact_id_by_session.has(conversation_session_id) ||
            entry.turn_by_session.has(conversation_session_id)
        if (!known) return null
        const { turn_id, turn_request_ids } = this.resolveTarget(
            agent_id,
            conversation_session_id,
            true
        )
        return turn_id !== undefined ? { turn_id, turn_request_ids } : {}
    }

    /**
     * An input reaches a session: it opens a turn if the session is idle, or
     * joins the one in flight (Claude Code takes it into the running turn).
     */
    private noteTurnInput(entry: AgentStream, session_id: string, request_id: string): void {
        const turn = entry.turn_by_session.get(session_id)
        if (!turn) {
            entry.turn_by_session.set(session_id, {
                id: randomUUID(),
                request_ids: [request_id],
                absorbed: 1,
            })
            return
        }
        if (turn.request_ids.includes(request_id)) return
        // Past the cap the id is still recorded (one more), so `resolveTarget`
        // sees the turn as too long and drops it: it can't be judged whole.
        if (turn.request_ids.length <= MAX_TURN_INPUTS) turn.request_ids.push(request_id)
    }

    /**
     * Write an MCP envelope into the container's stdin. Used by the
     * dispatcher to deliver `mcp:response` acks (and any future push
     * topics — none live today). Returns false when no stream exists
     * (container is gone or never spawned locally).
     */
    writeMcp(agent_id: number, envelope: McpEnvelope): boolean {
        const entry = this.streams.get(agent_id)
        if (!entry) return false
        try {
            entry.stream.write(`${JSON.stringify(envelope)}\n`)
            return true
        } catch (err) {
            this.logger.warn(
                {
                    agent_id,
                    err: err instanceof Error ? err.message : String(err),
                },
                'failed to write MCP envelope to container stdin'
            )
            return false
        }
    }

    /**
     * Write a control envelope (NOT an MCP envelope, NOT stream-json
     * input) into the container's stdin. The wrapper's stdin dispatcher
     * recognises these by their `type` field. Used for `skills_changed`
     * (skills hot-reload) — a fire-and-forget signal to recycle the
     * claude pool so a fresh skill catalog is picked up. Returns false
     * when no stream exists (container gone / never spawned locally).
     */
    writeControl(agent_id: number, envelope: { type: string; [k: string]: unknown }): boolean {
        const entry = this.streams.get(agent_id)
        if (!entry) return false
        try {
            entry.stream.write(`${JSON.stringify(envelope)}\n`)
            return true
        } catch (err) {
            this.logger.warn(
                {
                    agent_id,
                    err: err instanceof Error ? err.message : String(err),
                },
                'failed to write control envelope to container stdin'
            )
            return false
        }
    }

    /**
     * Attach to a container's stdio. Idempotent: a second call for the
     * same agent_id is a no-op (we already have a stream).
     */
    async attach(opts: {
        agent_id: number
        container_id: string
        session_id: string
        /**
         * OPEN conversation routes (session_id → conversation_id) from
         * the control. Pre-seeds the routing map so agent:output gets
         * stamped with the right conversation_id from the first turn,
         * even before any agent:input this run. Optional/empty for old
         * control versions or agents with no open conversations.
         */
        conversations?: ReadonlyArray<{ session_id: string; conversation_id: number }>
    }): Promise<void> {
        if (this.streams.has(opts.agent_id)) {
            this.logger.debug({ agent_id: opts.agent_id }, 'attach skipped — already streaming')
            return
        }
        const inflight = this.attaching.get(opts.agent_id)
        if (inflight) return inflight
        const job = this.doAttach(opts).finally(() => this.attaching.delete(opts.agent_id))
        this.attaching.set(opts.agent_id, job)
        return job
    }

    /** ¿Hay un stream vivo con este agente? */
    /** The agents with a live stream on this machine. */
    attachedAgents(): number[] {
        return [...this.streams.keys()]
    }

    isAttached(agent_id: number): boolean {
        return this.streams.has(agent_id)
    }

    private async doAttach(opts: Parameters<AgentStreamManager['attach']>[0]): Promise<void> {
        const log = this.logger.child({
            agent_id: opts.agent_id,
            container_id: opts.container_id,
        })

        // Even if the attach below fails: the container is alive and its
        // launcher already holds the token.
        await this.keychain?.adopt(opts.agent_id, opts.container_id)

        log.info('attaching to container stdio…')
        let stream: NodeJS.ReadWriteStream
        try {
            stream = await this.docker.attachContainer(opts.container_id)
        } catch (err) {
            log.error(
                { err: err instanceof Error ? err.message : String(err) },
                'failed to attach to container stdio'
            )
            return
        }
        log.info('attach duplex opened, wiring demux and parser')

        const stdout = new PassThrough()
        const stderr = new PassThrough()
        this.docker.demuxAttachStream(stream, stdout, stderr)

        // #529 — con qué generación de credenciales corre este contenedor.
        // Se lee de SU entorno, no de lo que nos manden: es donde el control la
        // horneó junto al propio secreto, así que contesta la pregunta exacta
        // («qué credenciales lleva puestas») y no una parecida. Y por eso vale
        // igual en los tres caminos que llegan aquí —arranque, re-enganche tras
        // un reinicio nuestro, y recreación por cambio de imagen, que hereda el
        // entorno— sin que ninguno tenga que acordarse de pasárnosla.
        //
        // Si el inspect falla o el contenedor es anterior a esto se queda sin
        // generación, y entonces el control no descarta nada: el comportamiento
        // de hoy.
        const credentials_epoch = await this.readCredentialsEpoch(opts.container_id, log)

        const entry: AgentStream = {
            agent_id: opts.agent_id,
            container_id: opts.container_id,
            session_id: opts.session_id,
            stream,
            seq: 0,
            conversation_id_by_session: new Map(
                (opts.conversations ?? []).map((c) => [c.session_id, c.conversation_id])
            ),
            contact_id_by_session: new Map(),
            last_active_session_id: null,
            turn_by_session: new Map(),
        }
        this.streams.set(opts.agent_id, entry)

        const ctx: ClassifierContext = {
            agent_id: opts.agent_id,
            session_id: opts.session_id,
            next_seq: () => ++entry.seq,
            credentials_epoch,
        }

        const parser = new NDJSONStreamParser({
            onEvent: (event) => this.dispatch(event, ctx, entry),
            logger: this.logger,
        })

        stdout.on('data', (chunk: Buffer) => parser.push(chunk))
        stdout.on('end', () => parser.end())

        stderr.on('data', (chunk: Buffer) => {
            // Wrapper-level pino logs from the container's main.ts. We
            // surface them locally so the operator can grep `docker logs
            // kj-supervisor` for cross-correlation, but never forward
            // them as agent output (they aren't part of Claude Code's
            // conversation).
            log.debug({ stderr: chunk.toString('utf8').trim() }, 'agent stderr')
        })

        stream.on('end', () => {
            log.info('agent stream ended')
            // Sólo si sigue siendo el nuestro: tras un reinicio, el stream del
            // contenedor muerto puede cerrar cuando ya hay uno nuevo enganchado.
            if (this.streams.get(opts.agent_id) === entry) this.streams.delete(opts.agent_id)
        })
        stream.on('error', (err) => {
            log.warn(
                { err: err instanceof Error ? err.message : String(err) },
                'agent stream error'
            )
        })

        log.info('attached to agent stdio')
    }

    /**
     * Send a user message into the agent. Phase B: wraps the message
     * in an `{type:"input", conversation_session_id, message}` envelope
     * that kj-agent-base understands and routes to the right per-
     * conversation claude process. The supervisor also keeps a
     * session_id → conversation_id map so it can stamp every output
     * the container emits with the routing key the backend needs.
     *
     * If conversation_session_id is absent the agent falls back to its
     * default session (Phase A behaviour) — useful for old test paths.
     */
    /**
     * KJ-3: cut the turn in flight for a conversation. Resolves the target
     * session the same way `write()` does (explicit → last active → cold
     * session_id) and writes an `interrupt` control envelope; agent-base turns
     * it into a claude `control_request/interrupt` on that session's process.
     */
    interrupt(payload: AgentInterruptPayload): { ok: boolean; reason?: string } {
        const entry = this.streams.get(payload.agent_id)
        if (!entry) return { ok: false, reason: 'no_stream' }
        const session_id =
            payload.conversation_session_id ?? entry.last_active_session_id ?? entry.session_id
        const ok = this.writeControl(payload.agent_id, { type: 'interrupt', session_id })
        return ok ? { ok: true } : { ok: false, reason: 'write_failed' }
    }

    /**
     * Warm a conversation's session before a call starts (llamadas): the
     * wrapper (re)spawns it with the model/effort — and, with a provider per
     * conversation, the `session_env` — it must run with, so the recycle
     * happens while the UI rings instead of mid-sentence. Pure passthrough,
     * built field by field like the `agent:input` envelope; `session_env`
     * carries API keys and goes to stdin only. Returns false when no stream
     * exists (agent not attached locally).
     */
    warmup(payload: AgentWarmupPayload): boolean {
        const session_env = (payload as AgentWarmupWithSessionEnv).session_env
        return this.writeControl(payload.agent_id, {
            type: 'warmup',
            conversation_session_id: payload.conversation_session_id,
            ...(payload.model ? { model: payload.model } : {}),
            ...(payload.effort ? { effort: payload.effort } : {}),
            // Same rule as agent:input: only skip when absent.
            ...(session_env !== undefined ? { session_env } : {}),
            // Calentar la conversación de un cliente no puede arrancarla como el
            // usuario del agente: el aislamiento viaja igual que en la entrada.
            ...(payload.isolated ? { isolated: true } : {}),
        })
    }

    write(payload: AgentInputPayload): { ok: boolean; reason?: string } {
        const entry = this.streams.get(payload.agent_id)
        if (!entry) return { ok: false, reason: 'no_stream' }

        // Remember the (session_id → conversation_id) mapping so we can
        // tag agent:output events with conversation_id when the
        // container emits them.
        const sessionForInput = payload.conversation_session_id ?? entry.session_id
        if (payload.conversation_session_id && payload.conversation_id !== undefined) {
            entry.conversation_id_by_session.set(
                payload.conversation_session_id,
                payload.conversation_id
            )
        }
        // Persist contact_id keyed by this conversation's session so an MCP
        // call coming from it resolves to the right contact (KUJI-84 resolves
        // by the call's own session, NOT last_active_session_id). Keeping the
        // map also lets us reconstruct intent after restarts.
        if (payload.contact_id !== undefined) {
            entry.contact_id_by_session.set(sessionForInput, payload.contact_id)
        }
        entry.last_active_session_id = sessionForInput

        const envelope: Record<string, unknown> = {
            type: 'input',
            conversation_session_id: sessionForInput,
            message: payload.message,
        }
        // Attachments: forward the content blocks verbatim. The wrapper sets
        // the claude stdin `content` to this array (image/document media the
        // model can SEE) instead of the plain message string.
        if (payload.content_blocks?.length) envelope.content_blocks = payload.content_blocks
        if (payload.contact_name) envelope.contact_name = payload.contact_name
        if (payload.contact_id !== undefined) envelope.contact_id = payload.contact_id
        // Bounded, contact-scoped recent history (KUJI-36). The wrapper
        // prepends it as opening context ONLY when it starts the session
        // FRESH (cold wake) instead of --resume-ing the full transcript.
        if (payload.recent_context) envelope.recent_context = payload.recent_context
        // Fire-and-forget (webhook): the wrapper reaps this session fast after
        // the turn instead of keeping it warm. Pure passthrough.
        if (payload.ephemeral) envelope.ephemeral = true
        // Per-conversation model (KUJI-39): the wrapper starts/recycles this
        // session's claude with `--model <this>`. Pure passthrough.
        if (payload.model) envelope.model = payload.model
        // Y el nivel de razonamiento con él (#277). Es otra bandera de arranque,
        // así que viaja pegado al modelo: el wrapper recicla la sesión una sola
        // vez y aplica los dos. Se quedaba por el camino, y sin esto el ajuste
        // por conversación llegaba hasta aquí y moría.
        if (payload.effort) envelope.effort = payload.effort
        // Per-conversation context cap (eje A): the wrapper compacts the
        // session in place when its context crosses it. Pure passthrough
        // (0 = no cap, so forward it too — only skip when absent).
        if (payload.max_context_tokens !== undefined)
            envelope.max_context_tokens = payload.max_context_tokens
        // Long-task limits (kj-backend §6, 2026-09-19): how long a turn may go
        // without progress before the wrapper gives it up, and how long work it
        // left in the background is protected after it closes. The control
        // stamps them on every input; the wrapper applies them per session.
        // Pure passthrough, same rule as the context cap: only skip when absent
        // (absent = the container default).
        if (payload.stall_limit_ms !== undefined) envelope.stall_limit_ms = payload.stall_limit_ms
        if (payload.background_task_limit_ms !== undefined)
            envelope.background_task_limit_ms = payload.background_task_limit_ms
        // Model provider per conversation: the wrapper applies this env to THIS
        // conversation's claude process only, so two conversations of the same
        // container can run against different providers. Pure passthrough, and
        // it carries API keys: it goes to stdin and NOWHERE else — never into a
        // log line (the handler logs ids only, and the logger redacts the key
        // as a backstop). Only skip when absent, same rule as the limits above.
        const session_env = (payload as AgentInputWithSessionEnv).session_env
        if (session_env !== undefined) envelope.session_env = session_env
        // A conversation forked from another at a message: the wrapper seeds its
        // first transcript from the source one, cut there. Pure passthrough; the
        // control only sends it until the fork's first turn is delivered.
        const fork_from = (payload as AgentInputWithFork).fork_from
        if (fork_from) envelope.fork_from = fork_from
        // La conversación de un cliente (o de un canal privado) corre con su
        // propio uid. El control lo pedía y se quedaba aquí: el agente nunca lo
        // veía y la arrancaba como el usuario del agente, con el HOME de todos.
        if (payload.isolated) envelope.isolated = true
        // «Sugerencia de respuesta»: el control la pide sólo para el chat del
        // panel de quien la tiene encendida. Pure passthrough; absent = none.
        if ((payload as AgentInputWithReplySuggestions).reply_suggestions) {
            envelope.reply_suggestions = true
        }
        const line = `${JSON.stringify(envelope)}\n`

        try {
            entry.stream.write(line)
            // Before the first tool call of this input can come back.
            this.noteTurnInput(entry, sessionForInput, payload.request_id)
            return { ok: true }
        } catch (err) {
            this.logger.warn(
                {
                    agent_id: payload.agent_id,
                    err: err instanceof Error ? err.message : String(err),
                },
                'failed to write to agent stdin'
            )
            return { ok: false, reason: 'write_failed' }
        }
    }

    /**
     * Detach from a container (e.g. after it stops). Best-effort: the
     * attach stream may already be closed by the daemon.
     */
    detach(agent_id: number): void {
        const entry = this.streams.get(agent_id)
        if (!entry) return
        try {
            entry.stream.end()
        } catch {
            // ignore — stream may already be torn down
        }
        this.streams.delete(agent_id)
        this.browser?.onDetach(agent_id)
        this.logger.debug({ agent_id }, 'detached from agent stdio')
    }

    /** Drop every active stream (shutdown). */
    detachAll(): void {
        for (const id of [...this.streams.keys()]) this.detach(id)
    }

    private dispatch(
        payload: Record<string, unknown>,
        ctx: ClassifierContext,
        entry: AgentStream
    ): void {
        // The launcher asking to start an isolated conversation with its own
        // uid. Only the launcher writes this stdout (it is PID 1's).
        if (isExecRequest(payload)) {
            if (this.exec) void this.exec.onRequest(entry.agent_id, entry.container_id, payload)
            return
        }

        // The launcher's web browser: answers to actions.
        if (isBrowserLine(payload)) {
            this.browser?.onContainerLine(entry.agent_id, payload)
            return
        }

        // kj-mcp envelope: the wrapper tagged this line as belonging to
        // the MCP subprocess, not Claude Code. Bypass the classifier
        // entirely and hand it off to the dispatcher. When the
        // dispatcher isn't wired (unit tests, older deployments) the
        // line is dropped silently — the wrapper just stops getting
        // responses for that request.
        if (isMcpEnvelope(payload)) {
            // Cast is safe — isMcpEnvelope just confirmed the marker.
            // See note on the predicate's signature for the why.
            const envelope = payload as unknown as McpEnvelope
            if (this.mcp) {
                this.mcp.onContainerLine(entry.agent_id, envelope)
            } else {
                this.logger.debug(
                    { agent_id: entry.agent_id, kind: envelope.kind },
                    'mcp envelope dropped — dispatcher not configured'
                )
            }
            return
        }

        // Phase B: kj-agent-base emits `{conversation_session_id, event}`
        // envelopes. Unwrap and remember which conversation_id we
        // should attach to the agent:output push.
        //
        // Phase A fallback: if there's no envelope (raw stream-json
        // event), treat the payload itself as the event and route to
        // the agent's default session.
        let event: Record<string, unknown>
        let conversation_session_id: string | undefined
        if (
            typeof payload.conversation_session_id === 'string' &&
            payload.event !== undefined &&
            typeof payload.event === 'object' &&
            payload.event !== null
        ) {
            conversation_session_id = payload.conversation_session_id
            event = payload.event as Record<string, unknown>
        } else {
            event = payload
        }

        const conversation_id = conversation_session_id
            ? entry.conversation_id_by_session.get(conversation_session_id)
            : undefined

        // The session's `result` closes its turn (the wrapper also sends one for
        // a turn whose process died). The input that opened it is spent; the ones
        // that landed mid-turn are still waiting — Claude Code takes each one as
        // its own turn right after this `result` — so they carry over as the next
        // turn, headed by the oldest. Dropping them left that follow-up turn with
        // no inputs, and a turn without inputs is never sealed: the person's own
        // message, typed while the agent was answering, could not use their
        // computer.
        //
        // Not the ones a tool result already went past: Claude Code folds them into
        // the running turn at that boundary, so they are spent. Carrying them over
        // put an input the control had tied to this turn into the next one, which
        // the seal rejects as `USED_BY_OTHER_TURN`; and as each turn carried the
        // last one over again, it repeated for as long as the person kept writing
        // while the agent worked.
        if (isToolResultEvent(event)) {
            const turn = entry.turn_by_session.get(conversation_session_id ?? entry.session_id)
            if (turn) turn.absorbed = turn.request_ids.length
        }
        if (event.type === 'result') {
            const key = conversation_session_id ?? entry.session_id
            const turn = entry.turn_by_session.get(key)
            const waiting = turn?.request_ids.slice(Math.max(1, turn.absorbed)) ?? []
            if (waiting.length > 0) {
                entry.turn_by_session.set(key, {
                    id: randomUUID(),
                    request_ids: waiting,
                    absorbed: 1,
                })
            } else {
                entry.turn_by_session.delete(key)
            }
        }

        // Patch the classifier context so the session_id stamped on the
        // output report matches the conversation's session (not just
        // the agent's default).
        const ctxForEvent: ClassifierContext = conversation_session_id
            ? { ...ctx, session_id: conversation_session_id }
            : ctx

        const classified = classifyStreamEvent(event, ctxForEvent)
        const output =
            conversation_id !== undefined
                ? { ...classified.output, conversation_id }
                : classified.output
        this.client.push('agent:output', output)
        if (classified.auth_required) {
            this.client.push(
                'agent:auth_required',
                conversation_id !== undefined
                    ? { ...classified.auth_required, conversation_id }
                    : classified.auth_required
            )
        }
        if (classified.error) {
            this.client.push('agent:error', classified.error)
        }
        if (classified.metrics) {
            // With a provider per conversation the control prices each turn at
            // the rates of the provider that SERVED it, so it needs to know
            // which conversation the turn belongs to. Same routing key as
            // agent:output; optional on the wire, an older control ignores it.
            const metrics: AgentMetricsWithConversation =
                conversation_id !== undefined
                    ? { ...classified.metrics, conversation_id }
                    : classified.metrics
            this.client.push('agent:metrics', metrics)
        }
    }
}
