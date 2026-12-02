/**
 * What an interactive shell of an SSH session has printed and the agent has not
 * read yet. The secret values of the session (the password the server asked
 * for, the references used in what was typed) are hidden when the text is
 * handed out, and the end of the text is held back while it could be the start
 * of one, so a value cut by a chunk boundary is never shown in two halves.
 */

import { StringDecoder } from 'node:string_decoder'

import { redactText } from './redact'

export const MAX_SHELL_BUFFER_CHARS = 1024 * 1024

/** CSI and OSC sequences, and the other two-character escapes: colours, cursor moves, titles. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is being matched
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g

export function stripAnsi(text: string): string {
    return text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** How many chars at the end of `text` are the beginning of one of `variants` (not all of it). */
export function heldTail(text: string, variants: string[]): number {
    let held = 0
    for (const variant of variants) {
        const most = Math.min(variant.length - 1, text.length)
        for (let k = most; k > held; k--) {
            if (text.endsWith(variant.slice(0, k))) {
                held = k
                break
            }
        }
    }
    return held
}

export class ShellBuffer {
    private text = ''
    private offset = 0
    private readonly decoder = new StringDecoder('utf8')
    /** When the last output arrived. */
    lastAt: number
    closed = false
    /** True once old output was dropped for want of room. */
    dropped = false

    constructor(private readonly now: () => number = Date.now) {
        this.lastAt = now()
    }

    push(chunk: Buffer): void {
        this.text += this.decoder.write(chunk)
        this.lastAt = this.now()
        if (this.text.length > MAX_SHELL_BUFFER_CHARS) {
            const excess = this.text.length - MAX_SHELL_BUFFER_CHARS
            this.text = this.text.slice(excess)
            this.offset = Math.max(0, this.offset - excess)
            this.dropped = true
        }
    }

    close(): void {
        this.text += this.decoder.end()
        this.closed = true
    }

    /** What has not been read, as it arrived. */
    pending(): string {
        return this.text.slice(this.offset)
    }

    /**
     * What has not been read, hidden and with the end held back if it could be the
     * start of a secret (unless the shell is closed: nothing more is coming). Marks
     * it as read.
     */
    take(variants: string[], ansi: boolean): string {
        const pending = this.pending()
        const hold = this.closed ? 0 : heldTail(pending, variants)
        const out = pending.slice(0, pending.length - hold)
        this.offset += out.length
        const hidden = redactText(out, variants)
        return ansi ? hidden : stripAnsi(hidden)
    }
}
