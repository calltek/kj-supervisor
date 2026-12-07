/**
 * References in the target URL (credenciales-por-referencia.md §2.3). Some
 * services take the key in the address itself: `?token=` (Bizneo) or a path
 * segment (Telegram's `/bot<token>/`). That the key travels there is the
 * service's choice; what kj-keychain keeps is that it goes only to the
 * credential's sites and never where it would decide the destination: the
 * host, the port, a user or the fragment.
 *
 * The URL is cut into pieces (each path segment, each query name and value),
 * decoded, searched and, once the values are known, re-encoded in place. Every
 * piece without a reference goes out byte for byte as the agent wrote it.
 */

import { KeychainError } from './errors'
import { type CredentialReference, extractReferences, mentionsReference } from './references'

interface Piece {
    /** As written in the URL. */
    raw: string
    /** Decoded, only for pieces with a reference. */
    text: string | null
}

export interface UrlReferences {
    refs: CredentialReference[]
    origin: string
    path: Piece[]
    /** Pairs of name and value; value is null for `?flag`. */
    query: [Piece, Piece | null][] | null
}

type Outside = (where: string) => KeychainError

/**
 * The references of `target`, or null when it has none. Throws if one is
 * where it must not be (host, port, user, fragment) or does not parse.
 */
export function urlReferences(raw: string, target: URL, outside: Outside): UrlReferences | null {
    if (!mentionsReference(raw)) return null
    if (mentionsReference(authorityOf(raw)) || mentionsReference(target.host)) {
        throw outside('el servidor de la URL')
    }
    if (mentionsReference(target.hash)) throw outside('el fragmento (#…) de la URL')

    const refs: CredentialReference[] = []
    const piece = (rawPiece: string, plusIsSpace: boolean): Piece => {
        const decoded = decode(rawPiece, plusIsSpace)
        if (!mentionsReference(rawPiece) && !mentionsReference(decoded)) {
            return { raw: rawPiece, text: null }
        }
        const found = extractReferences(decoded)
        if (!found || found.length === 0) {
            throw new KeychainError(
                'KEYCHAIN_BAD_REFERENCE',
                'La referencia de la URL no se entiende. El formato es ' +
                    '{{kj:<credencial>.<campo>}}, por ejemplo ?token={{kj:Bizneo.token}}.'
            )
        }
        refs.push(...found)
        return { raw: rawPiece, text: decoded }
    }

    const path = target.pathname.split('/').map((p) => piece(p, false))
    const search = target.search.slice(1)
    const query = target.search
        ? search.split('&').map((pair): [Piece, Piece | null] => {
              const eq = pair.indexOf('=')
              if (eq < 0) return [piece(pair, true), null]
              return [piece(pair.slice(0, eq), true), piece(pair.slice(eq + 1), true)]
          })
        : null
    if (refs.length === 0) return null
    return { refs, origin: `${target.protocol}//${target.host}`, path, query }
}

/**
 * The URL with the values in place, and each value as it was encoded in it so
 * that form is hidden from the answer too. The fragment never goes out.
 */
export function fillUrl(
    parsed: UrlReferences,
    values: Map<string, string>
): { url: string; encoded: string[] } {
    const encoded: string[] = []
    const fill = (p: Piece, keep: RegExp): string => {
        if (p.text === null) return p.raw
        let text = p.text
        for (const [raw, value] of values) {
            if (!text.includes(raw)) continue
            text = text.split(raw).join(value)
            encoded.push(encodePiece(value, keep))
        }
        return encodePiece(text, keep)
    }
    const path = parsed.path.map((p) => fill(p, PATH_KEEP)).join('/')
    const query = parsed.query
        ? `?${parsed.query
              .map(([name, value]) =>
                  value === null
                      ? fill(name, QUERY_KEEP)
                      : `${fill(name, QUERY_KEEP)}=${fill(value, QUERY_KEEP)}`
              )
              .join('&')}`
        : ''
    return { url: `${parsed.origin}${path}${query}`, encoded }
}

/** `scheme://user@host:port`, as written: before the first / ? or # after `//`. */
function authorityOf(raw: string): string {
    const start = raw.indexOf('//')
    if (start < 0) return raw
    const rest = raw.slice(start + 2)
    const end = rest.search(/[/?#]/)
    return raw.slice(0, start + 2 + (end < 0 ? rest.length : end))
}

function decode(text: string, plusIsSpace: boolean): string {
    try {
        return decodeURIComponent(plusIsSpace ? text.replace(/\+/g, ' ') : text)
    } catch {
        return text
    }
}

// Characters left as they are once encodeURIComponent has run: those a path
// segment (RFC 3986 pchar) or a query piece carry literally. `/` in a segment,
// and `& = + #` in the query, stay escaped: they would change the structure.
const PATH_KEEP = /%(3A|40|21|24|26|27|28|29|2A|2B|2C|3B|3D)/g
const QUERY_KEEP = /%(3A|40|2F|3F|21|24|27|28|29|2A|2C|3B)/g

function encodePiece(text: string, keep: RegExp): string {
    return encodeURIComponent(text).replace(keep, (escaped) => decodeURIComponent(escaped))
}
