import { describe, expect, test } from 'bun:test'

import { isTailnetHost } from './tailnet-host'

describe('what belongs to the tailnet', () => {
    test('tailnet addresses and MagicDNS names only', () => {
        for (const host of [
            '100.64.0.1',
            '100.101.102.103',
            '100.127.255.254',
            'delta',
            'delta.tail1234.ts.net',
            'fd7a:115c:a1e0::1',
        ]) {
            expect(isTailnetHost(host)).toBe(true)
        }
        for (const host of [
            '100.63.0.1',
            '100.128.0.1',
            '10.0.0.1',
            '192.168.1.10',
            '127.0.0.1',
            '169.254.169.254',
            'example.com',
            'localhost.localdomain',
            '::1',
            'localhost',
            '',
            'a b',
        ]) {
            expect(isTailnetHost(host)).toBe(false)
        }
    })
})
