// ═══════════════════════════════════════════════════════════════════════════════
// Phase 2 scale work — select by attribute, bulk rename, inventory upsert/edit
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
import { queryNodes, effectiveRole, similarQuery, compileNameMatcher } from '../renderer/src/services/node-query'
// eslint-disable-next-line import/first
import { planRename } from '../renderer/src/services/bulk-rename'
// eslint-disable-next-line import/first
import { parseInventoryCsv, parseInventoryJson, mergeInventory, bulkEditInventory } from '../renderer/src/services/inventory-import'
// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'
// eslint-disable-next-line import/first
import { BulkNodeEditComponent } from '../renderer/src/components/bulk-node-edit.component'
// eslint-disable-next-line import/first
import type { TopologyNode } from '../renderer/src/api/interfaces'

function node (id: string, extra: Partial<TopologyNode> = {}): TopologyNode {
    return { id, label: id, type: 'switch', x: 0, y: 0, status: 'stopped', ports: [], ...extra }
}

const fabric = (): TopologyNode[] => [
    node('dc1-spine-1', { vendor: 'Juniper', x: 100, y: 0 }),
    node('dc1-spine-2', { vendor: 'Juniper', x: 300, y: 0 }),
    node('dc1-leaf-1', { vendor: 'Arista', x: 0, y: 200, mgmtIp: '10.0.0.1', sshUsername: 'a', sshPassword: 'b' }),
    node('dc1-leaf-2', { vendor: 'Arista', x: 200, y: 205 }),
    node('dc1-leaf-10', { vendor: 'Arista', x: 400, y: 195, model: 'DCS-7050SX3' }),
    node('dc2-leaf-1', { vendor: 'juniper', role: 'leaf' }),
    node('srv1', { type: 'server' }),
]

// ─── Select matching ───────────────────────────────────────────────────────────

describe('node query', () => {
    const ids = (r: { nodes: TopologyNode[] }) => r.nodes.map(n => n.id)

    it('infers roles from names like the config emitter does', () => {
        expect(effectiveRole({ label: 'DC1-Spine-1' })).toBe('spine')
        expect(effectiveRole({ label: 'border-leaf-1' })).toBe('border-leaf')
        expect(effectiveRole({ label: 'x', role: 'core' })).toBe('core')
        expect(effectiveRole({ label: 'x', role: 'custom' })).toBe('custom')
    })

    it('filters by glob, regex, role, vendor, type, model, login and mgmt IP', () => {
        const n = fabric()
        expect(ids(queryNodes(n, { name: 'dc1-leaf-*' }))).toEqual(['dc1-leaf-1', 'dc1-leaf-2', 'dc1-leaf-10'])
        expect(ids(queryNodes(n, { name: 'dc1-leaf-?, srv*' }))).toEqual(['dc1-leaf-1', 'dc1-leaf-2', 'srv1'])
        expect(ids(queryNodes(n, { name: '/^dc[12]-leaf-1$/' }))).toEqual(['dc1-leaf-1', 'dc2-leaf-1'])
        expect(ids(queryNodes(n, { roles: ['spine'] }))).toEqual(['dc1-spine-1', 'dc1-spine-2'])
        expect(ids(queryNodes(n, { vendors: ['JUNIPER'] }))).toEqual(['dc1-spine-1', 'dc1-spine-2', 'dc2-leaf-1'])
        expect(ids(queryNodes(n, { vendors: [''] }))).toEqual(['srv1'])
        expect(ids(queryNodes(n, { types: ['server'] }))).toEqual(['srv1'])
        expect(ids(queryNodes(n, { model: '7050' }))).toEqual(['dc1-leaf-10'])
        expect(ids(queryNodes(n, { roles: ['leaf'], login: 'present' }))).toEqual(['dc1-leaf-1'])
        expect(ids(queryNodes(n, { roles: ['leaf'], mgmtIp: 'missing' }))).toEqual(['dc1-leaf-2', 'dc1-leaf-10', 'dc2-leaf-1'])
        expect(ids(queryNodes(n, { zoneNodeIds: ['srv1', 'dc1-leaf-2'] }))).toEqual(['dc1-leaf-2', 'srv1'])
    })

    it('reports a bad regex instead of throwing', () => {
        expect(typeof compileNameMatcher('/([/')).toBe('string')
        expect(queryNodes(fabric(), { name: '/([/' }).error).toMatch(/Invalid regex/)
    })

    it('Select Similar = same role, vendor and type', () => {
        const n = fabric()
        expect(ids(queryNodes(n, similarQuery(n[2])))).toEqual(['dc1-leaf-1', 'dc1-leaf-2', 'dc1-leaf-10'])
    })
})

// ─── Bulk rename ───────────────────────────────────────────────────────────────

describe('bulk rename', () => {
    const leaves = () => fabric().filter(n => n.label.startsWith('dc1-leaf'))

    it('pattern numbering in natural-name order with padding and tokens', () => {
        const p = planRename(leaves(), fabric(), { mode: 'pattern', pattern: 'pod1-{role}-{n:2}' })
        expect(p.rows.map(r => `${r.old}>${r.next}`)).toEqual([
            'dc1-leaf-1>pod1-leaf-01', 'dc1-leaf-2>pod1-leaf-02', 'dc1-leaf-10>pod1-leaf-03',
        ])
        expect(p.conflicts).toBe(0)
        expect(p.changed).toBe(3)
    })

    it('position order numbers rows left → right', () => {
        const spinesAndLeaves = fabric().filter(n => n.label.startsWith('dc1-'))
        const p = planRename(spinesAndLeaves, fabric(), { mode: 'pattern', pattern: 'n{n}', order: 'position', start: 10, step: 10 })
        expect(p.rows.map(r => `${r.old}>${r.next}`)).toEqual([
            'dc1-spine-1>n10', 'dc1-spine-2>n20', 'dc1-leaf-1>n30', 'dc1-leaf-2>n40', 'dc1-leaf-10>n50',
        ])
    })

    it('find/replace, plain and regex with groups', () => {
        expect(planRename(leaves(), fabric(), { mode: 'replace', find: 'DC1-', replaceWith: 'dc9-' }).rows.map(r => r.next))
            .toEqual(['dc9-leaf-1', 'dc9-leaf-2', 'dc9-leaf-10'])
        expect(planRename(leaves(), fabric(), { mode: 'replace', find: 'DC1-', replaceWith: 'x', caseSensitive: true }).changed).toBe(0)
        expect(planRename(leaves(), fabric(), { mode: 'replace', find: 'leaf-(\\d+)', replaceWith: 'tor$1', regex: true }).rows.map(r => r.next))
            .toEqual(['dc1-tor1', 'dc1-tor2', 'dc1-tor10'])
    })

    it('flags duplicates, collisions with other devices, empty and odd names', () => {
        const all = fabric()
        expect(planRename(leaves(), all, { mode: 'pattern', pattern: 'leaf' }).error).toMatch(/\{n\}/)
        const collide = planRename(leaves(), all, { mode: 'replace', find: 'dc1', replaceWith: 'dc2' })
        expect(collide.rows.find(r => r.old === 'dc1-leaf-1')!.conflict).toMatch(/another device/)
        expect(collide.conflicts).toBe(1)
        const empty = planRename(leaves(), all, { mode: 'replace', find: '.*', replaceWith: '', regex: true })
        expect(empty.rows.every(r => r.conflict === 'empty name' || r.conflict === 'duplicate in this rename')).toBe(true)
        const odd = planRename([all[0]], all, { mode: 'pattern', pattern: 'spine one' })
        expect(odd.rows[0].warning).toBeTruthy()
        expect(odd.conflicts).toBe(0)
        // swapping two names within the selection is allowed (step −1)
        const swap = planRename(all.slice(0, 2), all, { mode: 'pattern', pattern: 'dc1-spine-{n}', start: 2, step: -1 })
        expect(swap.rows.map(r => `${r.old}>${r.next}`)).toEqual(['dc1-spine-1>dc1-spine-2', 'dc1-spine-2>dc1-spine-1'])
        expect(swap.conflicts).toBe(0)
    })

    it('bulk edit applies a rename as one undo step and refuses conflicts', () => {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify({ id: 't', name: 't', links: [], createdAt: '', updatedAt: '', nodes: fabric() }))
        const cmp = new BulkNodeEditComponent(svc, { markForCheck () {} } as any)
        cmp.nodeIds = ['dc1-leaf-1', 'dc1-leaf-2', 'dc1-leaf-10']
        cmp.ngOnInit()

        cmp.renameMode = 'replace'; cmp.renameFind = 'dc1'; cmp.renameReplace = 'dc2'
        const before = svc.topology
        cmp.apply()
        expect(cmp.error).toMatch(/conflict/)
        expect(svc.topology).toBe(before)

        cmp.renameMode = 'pattern'; cmp.renamePattern = 'pod-{n:3}'
        cmp.error = ''
        cmp.apply()
        expect(svc.topology.nodes.filter(n => n.label.startsWith('pod-')).map(n => n.label).sort())
            .toEqual(['pod-001', 'pod-002', 'pod-003'])
        svc.undo()
        expect(svc.topology.nodes.some(n => n.label.startsWith('pod-'))).toBe(false)
    })
})

// ─── Inventory import / bulk edit ──────────────────────────────────────────────

describe('inventory import', () => {
    const valid = (ip: string) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)
    const existing = () => [
        { hostname: 'r1', mgmtIp: '10.0.0.1', vendor: 'juniper', model: 'mx', interfaces: ['ge-0/0/0'], sshUsername: 'old', sshPassword: 'oldpw' },
        { hostname: 'r2', mgmtIp: '10.0.0.2', vendor: 'arista', model: '', interfaces: [] },
    ]

    it('parses CSV with quoted fields and header aliases', () => {
        const rows = parseInventoryCsv('name,ip,platform,hardware,username,password\n"r1, rack 5",10.0.0.1,juniper,mx,u,"p""w"\n\n')
        expect(rows).toEqual([{ hostname: 'r1, rack 5', mgmtIp: '10.0.0.1', vendor: 'juniper', model: 'mx', sshUsername: 'u', sshPassword: 'p"w' }])
        expect(parseInventoryJson('{"devices":[{"name":"r9","ip":"10.0.0.9"}]}')[0]).toMatchObject({ hostname: 'r9', mgmtIp: '10.0.0.9' })
    })

    it("'add' mode keeps the old behaviour: matches are skipped", () => {
        const r = mergeInventory(existing(), [
            { hostname: 'r1', mgmtIp: '', vendor: 'cisco', model: '', sshUsername: '', sshPassword: '' },
            { hostname: 'r3', mgmtIp: '10.0.0.3', vendor: '', model: '', sshUsername: '', sshPassword: '' },
        ], 'add', valid)
        expect([r.added, r.skippedDup, r.updated]).toEqual([1, 1, 0])
        expect(r.devices[0].vendor).toBe('juniper')
    })

    it("'upsert' updates non-empty cells, keeps empty ones, tracks IP changes", () => {
        const r = mergeInventory(existing(), [
            { hostname: 'R1', mgmtIp: '10.0.0.11', vendor: '', model: 'mx304', sshUsername: 'new', sshPassword: '' },
            { hostname: '', mgmtIp: '10.0.0.2', vendor: 'arista', model: '', sshUsername: '', sshPassword: '' },
            { hostname: 'r4', mgmtIp: 'bad-ip!', vendor: '', model: '', sshUsername: '', sshPassword: '' },
        ], 'upsert', valid)
        expect([r.added, r.updated, r.unchanged, r.skippedInvalid]).toEqual([0, 1, 1, 1])
        expect(r.devices[0]).toMatchObject({ hostname: 'r1', mgmtIp: '10.0.0.11', vendor: 'juniper', model: 'mx304', sshUsername: 'new', sshPassword: 'oldpw', interfaces: ['ge-0/0/0'] })
        expect(r.ipChanges).toEqual([{ hostname: 'r1', oldIp: '10.0.0.1', newIp: '10.0.0.11' }])
    })

    it('refuses rows that would put two devices on one IP or rename by IP', () => {
        const r = mergeInventory(existing(), [
            { hostname: 'r1', mgmtIp: '10.0.0.2', vendor: '', model: '', sshUsername: '', sshPassword: '' },
            { hostname: 'r9', mgmtIp: '10.0.0.1', vendor: '', model: '', sshUsername: '', sshPassword: '' },
            { hostname: 'r9', mgmtIp: '', vendor: 'x', model: '', sshUsername: '', sshPassword: '' },
        ], 'upsert', valid)
        expect(r.conflicts).toHaveLength(2)
        expect(r.conflicts[0]).toMatch(/already belongs to r2/)
        expect(r.conflicts[1]).toMatch(/is r1 in inventory/)
        expect(r.skippedDup).toBe(1)                     // r9 repeated in the same file
        expect(r.devices.map(d => d.mgmtIp)).toEqual(['10.0.0.1', '10.0.0.2'])
    })

    it('bulk edit touches only selected rows and can clear logins', () => {
        const sel = new Set(['r1'])
        const ex = existing()
        const r = bulkEditInventory(ex, sel, { vendor: 'Juniper', clearLogin: true })
        expect(r.changed).toBe(1)
        expect(r.devices[0]).toMatchObject({ hostname: 'r1', vendor: 'Juniper' })
        expect('sshPassword' in r.devices[0]).toBe(false)
        expect(ex[0].sshPassword).toBe('oldpw')          // input not mutated
        expect(r.devices[1]).toBe(ex[1])                 // unselected row untouched
        const none = bulkEditInventory(existing(), sel, { vendor: 'juniper' })
        expect(none.changed).toBe(0)
    })
})
