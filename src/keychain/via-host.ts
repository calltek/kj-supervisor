/**
 * What may be asked of the agent's VPN (`X-Kj-Via: vpn`, and the `via: "vpn"`
 * of an SSH session): an address of the tailnet, the name of one of its
 * machines, or a private-network IP (a router behind a subnet router). A public
 * address, a plain DNS name, loopback, link-local, metadata and the host's own
 * networks are refused before anything is asked of the agent.
 */

import { isIP } from 'node:net'

import { isBlockedAddress, isPrivateLan } from './addresses'
import { isTailnetHost } from './connect-target'
import { KeychainError } from './errors'

export function assertViaHost(hostname: string): void {
    if (isIP(hostname) !== 0) {
        if (isTailnetHost(hostname)) return
        // Behind a subnet router: loopback, link-local, metadata and the host's own
        // networks stay closed.
        if (isBlockedAddress(hostname)) {
            throw new KeychainError(
                'KEYCHAIN_PRIVATE_ADDRESS',
                `${hostname} apunta a una dirección local, de enlace o reservada (loopback, ` +
                    'metadatos de la nube…) y no se puede usar con credenciales.'
            )
        }
        if (!isPrivateLan(hostname)) {
            throw new KeychainError(
                'KEYCHAIN_NOT_TAILNET',
                `${hostname} no es una dirección de la VPN ni de una red privada, así que no ` +
                    'se llega a ella por la VPN.'
            )
        }
        return
    }
    if (!isTailnetHost(hostname)) {
        throw new KeychainError(
            'KEYCHAIN_NOT_TAILNET',
            `«${hostname.slice(0, 80)}» no es una dirección de la VPN. Por la VPN se llega a la IP ` +
                'de Tailscale (100.x.y.z), al nombre de la máquina en la tailnet o a la IP de una ' +
                'red privada que un subnet router de la tailnet anuncia (como 192.168.1.1).'
        )
    }
}
