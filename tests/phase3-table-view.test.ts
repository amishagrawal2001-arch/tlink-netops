// ═══════════════════════════════════════════════════════════════════════════════
// Phase 3 — Table View: rows, validation, paste placement, apply as one undo
// ═══════════════════════════════════════════════════════════════════════════════

jest.mock('@angular/core', () => {
    const noopDecorator = () => (target: any) => target
    return { Injectable: noopDecorator }
})

// eslint-disable-next-line import/first
import {
    TABLE_COLUMNS, buildTable, filterRows, parseCell, parseClipboard, planCellEdits,
    planPaste, sortRows, toTsv,
} from '../renderer/src/services/table-model'
// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'
// eslint-disable-next-line import/first
import type { Topology, TopologyNode } from '../renderer/src/api/interfaces'

function node (id: string, extra: Partial<TopologyNode> = {}): TopologyNode {
    return {
        id, label: id, type: 'switch', x: 0, y: 0, status: 'stopped',
        ports: [
            { id: `${id}-p1`, label: 'et-0/0/1', enabled: true },
            { id: `${id}-p2`, label: 'et-0/0/2', enabled: true },
        ],
        ...extra,
    }
}

const topo = (): Topology => ({
    id: 't', name: 't', createdAt: '', updatedAt: '',
    nodes: [node('leaf-2', { vendor: 'Juniper' }), node('leaf-10', { vendor: 'Arista', asn: 65010 }), node('spine-1')],
    links: [
        { id: 'L1', type: 'ethernet', sourceNodeId: 'leaf-2', sourcePortId: 'leaf-2-p1', targetNodeId: 'spine-1', targetPortId: 'spine-1-p1' },
    ],
} as Topology)

const col = (entity: 'nodes' | 'ports' | 'links', key: string) => TABLE_COLUMNS[entity].find(c => c.key === key)!

describe('table rows', () => {
    it('builds device, interface and link rows with peers', () => {
        const t = topo()
        expect(buildTable(t, 'nodes').rows.map(r => r.cells.label)).toEqual(['leaf-2', 'leaf-10', 'spine-1'])
        const ports = buildTable(t, 'ports').rows
        expect(ports).toHaveLength(6)
        expect(ports[0]).toMatchObject({ id: 'leaf-2/leaf-2-p1', cells: { device: 'leaf-2', peer: 'spine-1:et-0/0/1', enabled: 'yes' } })
        expect(ports[4].cells.peer).toBe('leaf-2:et-0/0/1')
        const links = buildTable(t, 'links').rows
        expect(links[0].cells).toMatchObject({ aDevice: 'leaf-2', aPort: 'et-0/0/1', bDevice: 'spine-1', status: 'up' })
        expect(links[0].nodeIds).toEqual(['leaf-2', 'spine-1'])
    })

    it('filters with free text and column:value, sorts naturally with blanks last', () => {
        const { rows, columns } = buildTable(topo(), 'nodes')
        expect(filterRows(rows, columns, 'leaf').map(r => r.id)).toEqual(['leaf-2', 'leaf-10'])
        expect(filterRows(rows, columns, 'vendor:arista').map(r => r.id)).toEqual(['leaf-10'])
        expect(filterRows(rows, columns, 'leaf juniper').map(r => r.id)).toEqual(['leaf-2'])
        expect(sortRows(rows, 'label', 1).map(r => r.id)).toEqual(['leaf-2', 'leaf-10', 'spine-1'])
        expect(sortRows(rows, 'asn', -1).map(r => r.id)[0]).toBe('leaf-10')
        expect(sortRows(rows, 'vendor', 1).map(r => r.id)).toEqual(['leaf-10', 'leaf-2', 'spine-1'])
    })
})

describe('cell parsing', () => {
    it('validates and normalises values', () => {
        expect(parseCell('nodes', col('nodes', 'loopbackIp'), '10.0.0.1')).toEqual({ value: '10.0.0.1/32' })
        expect(parseCell('nodes', col('nodes', 'loopbackIpv6'), 'fd00::1')).toEqual({ value: 'fd00::1/128' })
        expect(parseCell('ports', col('ports', 'ipAddress'), '10.1.1.1')).toHaveProperty('error')
        expect(parseCell('ports', col('ports', 'ipAddress'), '10.1.1.1/31')).toEqual({ value: '10.1.1.1/31' })
        expect(parseCell('ports', col('ports', 'ipAddress'), '10.1.1.1/33')).toHaveProperty('error')
        expect(parseCell('nodes', col('nodes', 'asn'), '65001')).toEqual({ value: 65001 })
        expect(parseCell('nodes', col('nodes', 'asn'), 'abc')).toHaveProperty('error')
        expect(parseCell('nodes', col('nodes', 'asn'), '')).toEqual({ value: undefined })
        expect(parseCell('nodes', col('nodes', 'label'), ' ')).toHaveProperty('error')
        expect(parseCell('nodes', col('nodes', 'role'), 'SPINE')).toEqual({ value: 'spine' })
        expect(parseCell('nodes', col('nodes', 'role'), 'boss')).toHaveProperty('error')
        expect(parseCell('nodes', col('nodes', 'isisLevel'), '12')).toEqual({ value: 12 })
        expect(parseCell('ports', col('ports', 'enabled'), 'FALSE')).toEqual({ value: false })
        expect(parseCell('ports', col('ports', 'vlan'), '5000')).toHaveProperty('error')
        expect(parseCell('ports', col('ports', 'trunkAllowedVlans'), '100, 200-300')).toEqual({ value: '100,200-300' })
        expect(parseCell('ports', col('ports', 'trunkAllowedVlans'), '300-200')).toHaveProperty('error')
        expect(parseCell('nodes', col('nodes', 'mgmtIp'), 'not an ip!')).toHaveProperty('error')
    })
})

describe('edit planning', () => {
    it('keeps valid cells, reports invalid ones and drops no-ops', () => {
        const plan = planCellEdits(topo(), 'nodes', [
            { rowId: 'leaf-2', col: 'asn', text: '65002' },
            { rowId: 'leaf-10', col: 'asn', text: '65010' },     // unchanged
            { rowId: 'spine-1', col: 'mgmtIp', text: '999.1.1.1/x' },
            { rowId: 'spine-1', col: 'type', text: 'router' },   // read-only: ignored
            { rowId: 'leaf-10', col: 'vendor', text: '' },       // clear
        ])
        expect(plan.changed).toBe(2)
        expect(plan.nodes.get('leaf-2')).toEqual({ asn: 65002 })
        expect(plan.nodes.get('leaf-10')).toEqual({ vendor: undefined })
        expect(plan.errors).toEqual([expect.objectContaining({ rowId: 'spine-1', col: 'mgmtIp' })])
    })

    it('rejects duplicate hostnames but allows swapping names in one paste', () => {
        const dup = planCellEdits(topo(), 'nodes', [{ rowId: 'spine-1', col: 'label', text: 'LEAF-2' }])
        expect(dup.changed).toBe(0)
        expect(dup.errors[0].message).toMatch(/already used/)
        const swap = planCellEdits(topo(), 'nodes', [
            { rowId: 'leaf-2', col: 'label', text: 'leaf-10' },
            { rowId: 'leaf-10', col: 'label', text: 'leaf-2' },
        ])
        expect(swap.errors).toEqual([])
        expect(swap.changed).toBe(2)
    })

    it('rejects duplicate interface names on one device', () => {
        const p = planCellEdits(topo(), 'ports', [{ rowId: 'leaf-2/leaf-2-p2', col: 'label', text: 'et-0/0/1' }])
        expect(p.changed).toBe(0)
        expect(p.errors[0].message).toMatch(/already exists on leaf-2/)
    })

    it('link A/B IPs are written to the endpoint ports', () => {
        const p = planCellEdits(topo(), 'links', [
            { rowId: 'L1', col: 'aIp', text: '10.0.0.0/31' },
            { rowId: 'L1', col: 'bIp', text: '10.0.0.1/31' },
            { rowId: 'L1', col: 'status', text: 'down' },
        ])
        expect(p.ports.get('leaf-2')!.get('leaf-2-p1')).toEqual({ ipAddress: '10.0.0.0/31' })
        expect(p.ports.get('spine-1')!.get('spine-1-p1')).toEqual({ ipAddress: '10.0.0.1/31' })
        expect(p.links.get('L1')).toEqual({ status: 'down' })
        expect(p.changed).toBe(3)
    })
})

describe('clipboard', () => {
    it('parses Excel-style TSV with quotes and round-trips', () => {
        expect(parseClipboard('a\tb\r\nc\td\r\n')).toEqual([['a', 'b'], ['c', 'd']])
        expect(parseClipboard('"x\ny"\t"he said ""hi"""\n')).toEqual([['x\ny', 'he said "hi"']])
        expect(parseClipboard('single')).toEqual([['single']])
        expect(parseClipboard('a\t\n')).toEqual([['a', '']])
        const grid = [['a\tb', 'c'], ['"q"', '']]
        expect(parseClipboard(toTsv(grid))).toEqual(grid)
    })

    it('places, fills and tiles pasted grids; skips read-only and clips at edges', () => {
        const { rows, columns } = buildTable(topo(), 'nodes')
        const asn = columns.findIndex(c => c.key === 'asn')
        const type = columns.findIndex(c => c.key === 'type')

        // One value into a 3-row selection → fill.
        const fill = planPaste(rows, columns, { r0: 0, c0: asn, r1: 2, c1: asn }, [['65000']])
        expect(fill.edits.map(e => e.rowId)).toEqual(['leaf-2', 'leaf-10', 'spine-1'])

        // 2 values starting at row 2 of 3 → second one runs off the end.
        const clip = planPaste(rows, columns, { r0: 2, c0: asn, r1: 2, c1: asn }, [['1'], ['2']])
        expect(clip.edits).toHaveLength(1)
        expect(clip.clipped).toBe(1)

        // Pasting across the read-only Type column skips it.
        const ro = planPaste(rows, columns, { r0: 0, c0: type - 1, r1: 0, c1: type - 1 }, [['x', 'router', 'leaf']])
        expect(ro.skippedReadOnly).toBe(1)
        expect(ro.edits.map(e => e.col)).toEqual(['label', 'role'])
    })
})

describe('TopologyService.applyTableEdits', () => {
    it('applies a mixed paste as one undo step and regenerates configs', () => {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify(topo()))
        const before = svc.topology
        const plan = planCellEdits(svc.topology, 'ports', [
            { rowId: 'leaf-2/leaf-2-p1', col: 'ipAddress', text: '10.0.0.0/31' },
            { rowId: 'leaf-2/leaf-2-p2', col: 'enabled', text: 'no' },
            { rowId: 'spine-1/spine-1-p1', col: 'description', text: 'to leaf-2' },
        ])
        svc.applyTableEdits(plan)
        const leaf = svc.topology.nodes.find(n => n.id === 'leaf-2')!
        expect(leaf.ports[0].ipAddress).toBe('10.0.0.0/31')
        expect(leaf.ports[1].enabled).toBe(false)
        expect(svc.topology.nodes.find(n => n.id === 'spine-1')!.ports[0].description).toBe('to leaf-2')
        svc.undo()
        expect(svc.topology).toBe(before)
    })

    it('clears fields set to undefined and ignores an empty plan', () => {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify(topo()))
        svc.applyTableEdits(planCellEdits(svc.topology, 'nodes', [{ rowId: 'leaf-10', col: 'asn', text: '' }]))
        expect('asn' in svc.topology.nodes.find(n => n.id === 'leaf-10')!).toBe(false)
        const snap = svc.topology
        svc.applyTableEdits(planCellEdits(svc.topology, 'nodes', [{ rowId: 'leaf-10', col: 'vendor', text: 'Arista' }]))
        expect(svc.topology).toBe(snap)
    })
})
