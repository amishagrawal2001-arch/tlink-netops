// ═══════════════════════════════════════════════════════════════════════════════
// Phase 1 scale work — secrets at rest, credential profiles, bulk device edit
// ═══════════════════════════════════════════════════════════════════════════════

jest.mock('@angular/core', () => {
    const noopDecorator = () => (target: any) => target
    const noopProp = () => () => undefined
    class EventEmitter<T> { emitted: T[] = []; emit (v: T) { this.emitted.push(v) } }
    return {
        Injectable: noopDecorator, Component: noopDecorator,
        Input: noopProp, Output: noopProp,
        EventEmitter, ChangeDetectionStrategy: { OnPush: 0 },
        ChangeDetectorRef: class {},
    }
})

// eslint-disable-next-line import/first
import {
    SecretCipher, ENC_PREFIX, encryptSecret, decryptSecret,
    encryptPrefValue, decryptPrefValue, encryptJsonDocument, decryptJsonDocument,
} from '../app/src/secrets'
// eslint-disable-next-line import/first
import { encryptTopologySecrets, decryptTopologySecrets, SecretsBridge } from '../renderer/src/services/topology-secrets'
// eslint-disable-next-line import/first
import { resolveSshCredentials, matchCredentialProfile, CredentialProfile } from '../renderer/src/services/inventory-creds'
// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'
// eslint-disable-next-line import/first
import { BulkNodeEditComponent } from '../renderer/src/components/bulk-node-edit.component'
// eslint-disable-next-line import/first
import type { TopologyNode } from '../renderer/src/api/interfaces'

/** Reversible fake "OS keystore" — base64 of a marker + plaintext. */
function fakeCipher (available = true, key = 'k1'): SecretCipher {
    return {
        available: () => available,
        encrypt: (p) => Buffer.from(`${key}:${p}`).toString('base64'),
        decrypt: (b) => {
            const s = Buffer.from(b, 'base64').toString()
            if (!s.startsWith(`${key}:`)) { throw new Error('wrong key') }
            return s.slice(key.length + 1)
        },
    }
}

function bridgeFor (c: SecretCipher): SecretsBridge {
    return {
        encrypt: (vs) => vs.map(v => encryptSecret(c, v)),
        decrypt: (vs) => vs.map(v => decryptSecret(c, v)),
    }
}

function node (id: string, extra: Partial<TopologyNode> = {}): TopologyNode {
    return { id, label: id, type: 'switch', x: 0, y: 0, status: 'stopped', ports: [], ...extra }
}

// ─── Main-process secret transforms ────────────────────────────────────────────

describe('secrets at rest (main process)', () => {
    it('round-trips, tags ciphertext, and passes plaintext/empties through', () => {
        const c = fakeCipher()
        const enc = encryptSecret(c, 'hunter2') as string
        expect(enc.startsWith(ENC_PREFIX)).toBe(true)
        expect(enc).not.toContain('hunter2')
        expect(decryptSecret(c, enc)).toBe('hunter2')
        expect(encryptSecret(c, enc)).toBe(enc)               // no double encryption
        expect(encryptSecret(c, '')).toBe('')
        expect(decryptSecret(c, 'legacy-plain')).toBe('legacy-plain')
    })

    it('keeps plaintext when the OS keystore is unavailable', () => {
        expect(encryptSecret(fakeCipher(false), 'pw')).toBe('pw')
    })

    it('ciphertext from another machine decrypts to null', () => {
        const enc = encryptSecret(fakeCipher(true, 'machineA'), 'pw')
        expect(decryptSecret(fakeCipher(true, 'machineB'), enc)).toBeNull()
    })

    it('encrypts only the secret fields of the inventory / profile prefs', () => {
        const c = fakeCipher()
        const inv = [{ hostname: 'r1', mgmtIp: '10.0.0.1', sshUsername: 'admin', sshPassword: 'pw' }]
        const stored = encryptPrefValue(c, 'device-inventory', inv) as any[]
        expect(stored[0].sshPassword.startsWith(ENC_PREFIX)).toBe(true)
        expect(stored[0].sshUsername).toBe('admin')
        expect(inv[0].sshPassword).toBe('pw')                  // input not mutated
        expect(encryptPrefValue(c, 'theme', 'dark')).toBe('dark')

        const back = decryptPrefValue(c, 'device-inventory', stored)
        expect((back.value as any[])[0].sshPassword).toBe('pw')
        expect(back.hadPlaintext).toBe(false)
        expect(decryptPrefValue(c, 'device-inventory', inv).hadPlaintext).toBe(true)   // legacy → re-save
    })

    it('encrypts secrets anywhere in an inventory sidecar document', () => {
        const c = fakeCipher()
        const doc = JSON.stringify({ devices: [{ host: 'r1', creds: { password: 'p', sshPassword: 's' }, note: 'password' }] })
        const enc = encryptJsonDocument(c, doc)
        expect(enc).not.toContain('"p"')
        expect(enc).not.toContain('"s"')
        expect(enc).toContain('"note": "password"')            // values aren't keys
        expect(JSON.parse(decryptJsonDocument(c, enc))).toEqual(JSON.parse(doc))
        expect(encryptJsonDocument(c, 'not json')).toBe('not json')
    })
})

// ─── Topology files ────────────────────────────────────────────────────────────

describe('topology file secrets', () => {
    const topo = () => ({
        nodes: [
            {
                id: 'a', sshUsername: 'admin', sshPassword: 'pw', bastionPassword: 'bp', snmpCommunity: 'public',
                staging: { users: [{ name: 'ops', password: 'up' }] },
                ports: [{ id: 'p0', description: 'password' }],
            },
        ],
        staging: { snmp: { community: 'c', v3AuthPassword: 'ap' }, aaa: { servers: [{ sharedSecret: 'ss' }] } },
    })

    it('encrypts every secret field in nodes and staging, nothing else', () => {
        const t: any = topo()
        const n = encryptTopologySecrets(t, bridgeFor(fakeCipher()))
        expect(n).toBe(7)
        const json = JSON.stringify(t)
        for (const secret of ['"pw"', '"bp"', '"public"', '"up"', '"c"', '"ap"', '"ss"']) { expect(json).not.toContain(secret) }
        expect(t.nodes[0].sshUsername).toBe('admin')
        expect(t.nodes[0].ports[0].description).toBe('password')

        expect(decryptTopologySecrets(t, bridgeFor(fakeCipher()))).toBe(0)
        expect(t).toEqual(topo())
    })

    it('drops secrets it cannot open (other machine, or no bridge) and counts them', () => {
        const t: any = topo()
        encryptTopologySecrets(t, bridgeFor(fakeCipher(true, 'A')))
        const copy = JSON.parse(JSON.stringify(t))
        expect(decryptTopologySecrets(t, bridgeFor(fakeCipher(true, 'B')))).toBe(7)
        expect(t.nodes[0].sshPassword).toBeUndefined()
        expect(t.nodes[0].sshUsername).toBe('admin')
        expect(decryptTopologySecrets(copy, null)).toBe(7)
    })

    it('TopologyService.exportJSON writes ciphertext and importJSON restores it', () => {
        const c = fakeCipher()
        ;(globalThis as any).window = {
            netopsAPI: {
                secretsEncrypt: (v: unknown[]) => v.map(x => encryptSecret(c, x)),
                secretsDecrypt: (v: unknown[]) => v.map(x => decryptSecret(c, x)),
            },
        }
        try {
            const svc = new TopologyService()
            svc.importJSON(JSON.stringify({ id: 't', name: 't', nodes: [node('a', { sshUsername: 'admin', sshPassword: 'pw' })], links: [], createdAt: '', updatedAt: '' }))
            expect(svc.getNode('a')!.sshPassword).toBe('pw')        // legacy plaintext still loads
            const json = svc.exportJSON()
            expect(json).not.toContain('"pw"')
            expect(svc.getNode('a')!.sshPassword).toBe('pw')        // in-memory topology untouched

            const svc2 = new TopologyService()
            svc2.importJSON(json)
            expect(svc2.getNode('a')!.sshPassword).toBe('pw')
            expect(svc2.lastImportLostSecrets).toBe(0)
        } finally {
            delete (globalThis as any).window
        }
    })
})

// ─── Credential profiles ───────────────────────────────────────────────────────

describe('credential profile resolution', () => {
    const profiles: CredentialProfile[] = [
        { id: 'def', name: 'Default', username: 'root', password: 'r', isDefault: true },
        { id: 'jnp', name: 'Juniper', username: 'jadmin', password: 'j', vendor: 'juniper' },
        { id: 'dc1', name: 'DC1', username: 'dc1', password: 'd', hostPattern: 'dc1-*' },
        { id: 'dc1j', name: 'DC1 Juniper', username: 'dc1j', password: 'dj', vendor: 'juniper', hostPattern: 'dc1-*, lab-??' },
    ]

    it('picks the most specific matching rule, else the default', () => {
        expect(matchCredentialProfile(profiles, { label: 'dc1-leaf-1', vendor: 'Juniper' })?.id).toBe('dc1j')
        expect(matchCredentialProfile(profiles, { label: 'dc1-leaf-1', vendor: 'Arista' })?.id).toBe('dc1')
        expect(matchCredentialProfile(profiles, { label: 'dc2-leaf-1', vendor: 'juniper' })?.id).toBe('jnp')
        expect(matchCredentialProfile(profiles, { label: 'lab-01', vendor: 'Juniper' })?.id).toBe('dc1j')
        expect(matchCredentialProfile(profiles, { label: 'lab-001', vendor: 'Juniper' })?.id).toBe('jnp')
        expect(matchCredentialProfile(profiles, { label: 'core', vendor: 'Cisco' })?.id).toBe('def')
        expect(matchCredentialProfile(profiles.filter(p => !p.isDefault), { label: 'core', vendor: 'Cisco' })).toBeUndefined()
    })

    it('resolution order: attached profile → node → inventory → rule → default', () => {
        const inv = [{ hostname: 'r-inv', sshUsername: 'invuser', sshPassword: 'invpw' }]
        const r = (n: TopologyNode) => resolveSshCredentials(n, inv, profiles)

        expect(r(node('x', { credentialProfileId: 'dc1', sshUsername: 'me', sshPassword: 'mine' })))
            .toMatchObject({ username: 'dc1', password: 'd', source: 'profile', profileName: 'DC1' })
        expect(r(node('dc1-a', { vendor: 'juniper', sshUsername: 'me', sshPassword: 'mine' })))
            .toMatchObject({ username: 'me', password: 'mine', source: 'node' })
        expect(r(node('r-inv'))).toMatchObject({ username: 'invuser', password: 'invpw', source: 'inventory' })
        expect(r(node('dc1-a', { vendor: 'Juniper' }))).toMatchObject({ username: 'dc1j', password: 'dj', source: 'profile' })
        expect(r(node('core'))).toMatchObject({ username: 'root', password: 'r', source: 'profile', profileName: 'Default' })
        // Partial node login is completed from the profile, keeping the node's username.
        expect(r(node('core', { sshUsername: 'me' }))).toMatchObject({ username: 'me', password: 'r' })
        // Attached profile that no longer exists → falls through to the normal order.
        expect(r(node('core', { credentialProfileId: 'gone' }))).toMatchObject({ username: 'root', source: 'profile' })
        // No profiles at all → unchanged legacy behaviour.
        expect(resolveSshCredentials(node('core'), [], [])).toMatchObject({ source: 'none' })
    })
})

// ─── Bulk edit ─────────────────────────────────────────────────────────────────

describe('bulk device edit', () => {
    function setup () {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify({
            id: 't', name: 't', links: [], createdAt: '', updatedAt: '',
            nodes: [
                node('leaf-10', { vendor: 'Juniper', role: 'leaf', credentialProfileId: 'p1', description: 'x' }),
                node('leaf-2', { vendor: 'Juniper', role: 'leaf', description: 'y' }),
                node('spine-1', { vendor: 'Arista', role: 'spine' }),
            ],
        }))
        const cmp = new BulkNodeEditComponent(svc, { markForCheck () {} } as any)
        cmp.nodeIds = ['leaf-10', 'leaf-2', 'spine-1']
        cmp.ngOnInit()
        return { svc, cmp }
    }

    it('shows shared values and marks disagreeing fields as mixed', () => {
        const { cmp } = setup()
        expect(cmp.mixed.vendor).toBe(2)
        expect(cmp.values.vendor).toBe('')
        expect(cmp.mixed.role).toBe(2)
        expect(cmp.values.sshPassword).toBe('')
    })

    it('writes only touched fields; blank clears; sequences follow natural hostname order', () => {
        const { svc, cmp } = setup()
        cmp.set('vendor', 'Nokia')
        cmp.set('description', '')
        cmp.mgmtMode = 'sequence'; cmp.mgmtStart = '172.20.20.254'; cmp.mgmtPrefixLen = '16'
        cmp.asnMode = 'sequence'; cmp.asnStart = '65001'
        const before = svc.topology
        cmp.apply()

        const byId = (id: string) => svc.getNode(id)!
        expect(['leaf-10', 'leaf-2', 'spine-1'].map(id => byId(id).vendor)).toEqual(['Nokia', 'Nokia', 'Nokia'])
        expect(byId('leaf-10').description).toBeUndefined()
        expect('description' in byId('leaf-10')).toBe(false)
        expect(byId('leaf-10').role).toBe('leaf')                       // untouched
        expect(byId('leaf-10').credentialProfileId).toBe('p1')          // untouched
        // natural order: leaf-2, leaf-10, spine-1 — crossing the .255 boundary
        expect(byId('leaf-2').mgmtIp).toBe('172.20.20.254/16')
        expect(byId('leaf-10').mgmtIp).toBe('172.20.20.255/16')
        expect(byId('spine-1').mgmtIp).toBe('172.20.21.0/16')
        expect([byId('leaf-2').asn, byId('leaf-10').asn, byId('spine-1').asn]).toEqual([65001, 65002, 65003])

        svc.undo()                                                       // one undo step for everything
        expect(svc.topology.nodes.map(n => n.vendor)).toEqual(before.nodes.map(n => n.vendor))
    })

    it('typing a login detaches an attached profile; picking a profile keeps it', () => {
        const { svc, cmp } = setup()
        cmp.set('sshUsername', 'ops')
        cmp.apply()
        expect(svc.getNode('leaf-10')!.credentialProfileId).toBeUndefined()
        expect(svc.getNode('leaf-10')!.sshUsername).toBe('ops')

        const s2 = setup()
        s2.cmp.set('credentialProfileId', 'p9')
        s2.cmp.set('sshUsername', 'ops')
        s2.cmp.apply()
        expect(s2.svc.getNode('spine-1')!.credentialProfileId).toBe('p9')
    })

    it('rejects invalid input without changing anything', () => {
        const { svc, cmp } = setup()
        const before = svc.topology
        cmp.set('sshPort', '70000')
        cmp.apply()
        expect(cmp.error).toMatch(/port/i)
        expect(svc.topology).toBe(before)

        cmp.reset('sshPort')
        cmp.mgmtMode = 'sequence'; cmp.mgmtStart = '10.0.0.300'
        cmp.apply()
        expect(cmp.error).toMatch(/not a valid IPv4/)
        expect(svc.topology).toBe(before)
    })
})
