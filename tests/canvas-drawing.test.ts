// ═══════════════════════════════════════════════════════════════════════════════
// Regression tests — canvas drawing behaviour backed by TopologyService
//
//  • Undo coalescing: a drag patches on every mousemove; inside a transaction
//    that must be ONE undo step (it used to flood the 50-entry history).
//  • Paste: links between copied nodes come along; per-device identity
//    (mgmt IP, loopbacks, serial, SIDs) does not.
//  • Zones: membership follows geometry, deleted nodes are dropped.
//  • Stacking order: bring-to-front / send-to-back reorder within a layer.
//  • Link style: saved on export; legacy routing 'straight' migrates on load.
// ═══════════════════════════════════════════════════════════════════════════════

jest.mock('@angular/core', () => ({
    Injectable: () => (target: any) => target,
}))

// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'
// eslint-disable-next-line import/first
import type { TopologyNode, Topology } from '../renderer/src/api/interfaces'

function node (id: string, x = 0, y = 0, extra: Partial<TopologyNode> = {}): TopologyNode {
    return {
        id, label: id, type: 'switch', x, y, status: 'stopped',
        ports: [
            { id: 'p0', label: 'et-0/0/0', enabled: true, ipAddress: '10.0.0.1/31' },
            { id: 'p1', label: 'et-0/0/1', enabled: true },
        ],
        ...extra,
    }
}

function load (svc: TopologyService, t: Partial<Topology>): void {
    const ok = svc.importJSON(JSON.stringify({
        id: 't', name: 't', nodes: [], links: [], annotations: [],
        createdAt: '', updatedAt: '', ...t,
    }))
    expect(ok).toBe(true)
}

describe('undo coalescing', () => {
    it('collapses many patches inside a transaction into one undo step', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a', 0, 0)] })
        svc.renameTopology('before')          // one ordinary undo step

        svc.beginTransaction()
        for (let i = 1; i <= 120; i++) { svc.moveNode('a', i, i) }
        svc.endTransaction()

        expect(svc.getNode('a')!.x).toBe(120)
        svc.undo()
        expect(svc.getNode('a')!.x).toBe(0)                 // whole drag undone at once
        expect(svc.topology.name).toBe('before')            // earlier history survived
        svc.undo()
        expect(svc.topology.name).toBe('t')
        svc.redo(); svc.redo()
        expect(svc.getNode('a')!.x).toBe(120)
    })

    it('a transaction with no patches leaves no undo entry', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a')] })
        const before = svc.topology
        svc.transaction(() => undefined)
        svc.moveNode('a', 7, 7)                  // next real edit…
        svc.undo()                               // …undoes to exactly `before`
        expect(svc.topology).toBe(before)
    })

    it('without a transaction each patch is still its own step', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a')] })
        svc.moveNode('a', 5, 5)
        svc.moveNode('a', 9, 9)
        svc.undo()
        expect(svc.getNode('a')!.x).toBe(5)
    })
})

describe('paste', () => {
    it('copies links between pasted nodes and clears device identity', () => {
        const svc = new TopologyService()
        const a = node('a', 0, 0, { mgmtIp: '192.0.2.1', loopbackIp: '10.255.0.1/32', serialNumber: 'SN1', asn: 65001, nodeSid: 1 })
        const b = node('b', 200, 0, { mgmtIp: '192.0.2.2', loopbackIp: '10.255.0.2/32' })
        const c = node('c', 400, 0)
        load(svc, {
            nodes: [a, b, c],
            links: [
                { id: 'ab', type: 'ethernet', sourceNodeId: 'a', sourcePortId: 'p0', targetNodeId: 'b', targetPortId: 'p0' },
                { id: 'bc', type: 'ethernet', sourceNodeId: 'b', sourcePortId: 'p1', targetNodeId: 'c', targetPortId: 'p0' },
            ],
        })
        const links = svc.topology.links.filter(l => l.id === 'ab' || l.id === 'bc')
        const ids = svc.pasteNodes([svc.getNode('a')!, svc.getNode('b')!], links, 40, 40)

        expect(ids).toHaveLength(2)
        const [na, nb] = ids.map(id => svc.getNode(id)!)
        expect(na.mgmtIp).toBeUndefined()
        expect(na.loopbackIp).toBeUndefined()
        expect(na.serialNumber).toBeUndefined()
        expect(na.nodeSid).toBeUndefined()
        expect(na.asn).toBe(65001)                       // protocol design is kept
        expect(na.ports[0].ipAddress).toBeUndefined()
        expect(na.x).toBe(40)

        const newLinks = svc.topology.links.filter(l => ids.includes(l.sourceNodeId) || ids.includes(l.targetNodeId))
        expect(newLinks).toHaveLength(1)                 // a-b only; b-c's far end wasn't copied
        expect(newLinks[0].sourceNodeId).toBe(na.id)
        expect(newLinks[0].targetNodeId).toBe(nb.id)
        expect(newLinks[0].id).not.toBe('ab')

        svc.undo()                                       // one step removes nodes AND links
        expect(svc.topology.nodes).toHaveLength(3)
        expect(svc.topology.links).toHaveLength(2)
    })
})

describe('zone membership', () => {
    const zone = { id: 'z', type: 'rectangle' as const, x: 0, y: 0, width: 300, height: 300, text: '', isZone: true, zoneNodeIds: ['a'] }

    it('nodes join and leave zones by centre point', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a', 10, 10), node('b', 500, 500)], annotations: [zone] })

        svc.moveNode('b', 100, 100)
        svc.moveNode('a', 800, 800)
        svc.syncZoneMembership({ nodeIds: ['a', 'b'] })
        expect(svc.topology.annotations![0].zoneNodeIds).toEqual(['b'])
    })

    it('resizing a zone (zone scope) recomputes against every node', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a', 10, 10), node('b', 400, 10)], annotations: [zone] })
        svc.updateAnnotation('z', { width: 600 })
        svc.syncZoneMembership({ zoneIds: ['z'] })
        expect(new Set(svc.topology.annotations![0].zoneNodeIds)).toEqual(new Set(['a', 'b']))
    })

    it('no change → no undo entry', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a', 10, 10)], annotations: [zone] })
        const before = svc.topology
        svc.syncZoneMembership({ nodeIds: ['a'] })
        expect(svc.topology).toBe(before)        // nothing patched
    })

    it('deleting a node removes it from zones', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a', 10, 10)], annotations: [zone] })
        svc.removeNode('a')
        expect(svc.topology.annotations![0].zoneNodeIds).toEqual([])
    })
})

describe('stacking order', () => {
    it('reorders nodes and annotations within their layer', () => {
        const svc = new TopologyService()
        const ann = (id: string) => ({ id, type: 'rectangle' as const, x: 0, y: 0, width: 10, height: 10, text: '' })
        load(svc, { nodes: [node('a'), node('b'), node('c')], annotations: [ann('s1'), ann('s2'), ann('s3')] })

        svc.reorderNodes(['a'], 'front')
        expect(svc.topology.nodes.map(n => n.id)).toEqual(['b', 'c', 'a'])
        svc.reorderNodes(['c', 'a'], 'back')
        expect(svc.topology.nodes.map(n => n.id)).toEqual(['c', 'a', 'b'])

        svc.reorderAnnotations(['s3'], 'back')
        expect(svc.topology.annotations!.map(a => a.id)).toEqual(['s3', 's1', 's2'])
    })
})

describe('link style persistence', () => {
    const ab = { id: 'ab', type: 'ethernet' as const, sourceNodeId: 'a', sourcePortId: 'p0', targetNodeId: 'b', targetPortId: 'p0' }

    it('canvas-wide style is saved and restored', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a'), node('b')] })
        svc.setLinkStyle('straight')
        const json = svc.exportJSON()
        const svc2 = new TopologyService()
        svc2.importJSON(json)
        expect(svc2.topology.linkStyle).toBe('straight')
    })

    it("legacy routing 'straight' (= old 'orthogonal off') becomes the default", () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a'), node('b')], links: [{ ...ab, routing: 'straight' }] })
        expect(svc.topology.links[0].routing).toBeUndefined()
    })

    it("an explicit per-link 'straight' survives a save/load round trip", () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a'), node('b')], links: [ab] })
        svc.updateLinkConfig('ab', { routing: 'straight' })
        const svc2 = new TopologyService()
        svc2.importJSON(svc.exportJSON())
        expect(svc2.topology.links[0].routing).toBe('straight')
    })
})
