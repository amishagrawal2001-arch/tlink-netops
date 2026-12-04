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

// eslint-disable-next-line import/first
import { marqueeHits, rotatedBounds } from '../renderer/src/services/canvas-select'

describe('sweep selection', () => {
    const W = 80
    const H = 60
    const topo = {
        nodes: [node('a', 0, 0), node('b', 200, 0), node('c', 500, 500)],
        links: [
            { id: 'ab', type: 'ethernet', sourceNodeId: 'a', sourcePortId: 'p0', targetNodeId: 'b', targetPortId: 'p0' },
            { id: 'bc', type: 'ethernet', sourceNodeId: 'b', sourcePortId: 'p1', targetNodeId: 'c', targetPortId: 'p0' },
        ] as any,
        annotations: [
            { id: 'zone', type: 'rectangle', x: -50, y: -50, width: 1000, height: 1000, isZone: true },
            { id: 'note', type: 'text', x: 100, y: 100, width: 50, height: 20 },
        ] as any,
    }
    const mid = (l: any) => {
        const s = topo.nodes.find(n => n.id === l.sourceNodeId)!
        const t = topo.nodes.find(n => n.id === l.targetNodeId)!
        return { x: (s.x + t.x) / 2 + W / 2, y: (s.y + t.y) / 2 + H / 2 }
    }

    it('picks devices it touches, shapes fully inside, links by midpoint', () => {
        const hits = marqueeHits(topo, { x: 40, y: 20, w: 200, h: 120 }, () => W, () => H, mid)
        expect(hits.nodeIds).toEqual(['a', 'b'])          // both only partly covered
        expect(hits.shapeIds).toEqual(['note'])           // zone touched but not inside
        expect(hits.linkIds).toEqual(['ab'])
    })

    it('an empty area selects nothing', () => {
        const hits = marqueeHits(topo, { x: 1200, y: 1200, w: 50, h: 50 }, () => W, () => H, mid)
        expect(hits).toEqual({ nodeIds: [], shapeIds: [], linkIds: [] })
    })
})

describe('group drag', () => {
    it('batchMove moves devices and shapes in one patch; a whole drag undoes in one step', () => {
        const svc = new TopologyService()
        load(svc, {
            nodes: [node('a', 0, 0), node('b', 100, 0), node('c', 300, 300)],
            annotations: [{ id: 's', type: 'rectangle', x: 10, y: 10, width: 50, height: 50 } as any],
        })
        const before = svc.topology
        svc.transaction(() => {
            for (let d = 1; d <= 30; d++) {
                svc.batchMove([{ id: 'a', x: d, y: d }, { id: 'b', x: 100 + d, y: d }], [{ id: 's', x: 10 + d, y: 10 + d }])
            }
        })
        const t = svc.topology
        expect(t.nodes.map(n => [n.id, n.x, n.y])).toEqual([['a', 30, 30], ['b', 130, 30], ['c', 300, 300]])
        expect(t.annotations![0]).toMatchObject({ x: 40, y: 40 })
        expect(t.nodes[2]).toBe(before.nodes[2])          // untouched node keeps identity
        svc.undo()
        expect(svc.topology).toBe(before)
    })

    it('batchMove with nothing to move is a no-op', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a')] })
        const snap = svc.topology
        svc.batchMove([], [])
        expect(svc.topology).toBe(snap)
    })
})

describe('rotated shapes', () => {
    const line = { x: 300, y: 300, width: 200, height: 10 }

    it('rotatedBounds is the box the shape visibly occupies', () => {
        expect(rotatedBounds(line)).toEqual({ x: 300, y: 300, w: 200, h: 10 })
        // 90° / 270° / -90°: a vertical line through the same centre (400, 305)
        for (const rotation of [90, 270, -90]) {
            expect(rotatedBounds({ ...line, rotation })).toEqual({ x: 395, y: 205, w: 10, h: 200 })
        }
        expect(rotatedBounds({ ...line, rotation: 180 })).toEqual({ x: 300, y: 300, w: 200, h: 10 })
        const d = rotatedBounds({ ...line, rotation: 45 })
        expect(d.w).toBeCloseTo((200 + 10) * Math.SQRT1_2, 2)
        expect(d.x + d.w / 2).toBeCloseTo(400)
        expect(d.y + d.h / 2).toBeCloseTo(305)
    })

    it('sweep selection uses the rotated box', () => {
        const topo = { nodes: [], links: [], annotations: [{ id: 'L', type: 'line-h', ...line, rotation: 90 } as any] }
        const none = () => 0
        const mid = () => ({ x: 0, y: 0 })
        // Box around the VISIBLE vertical line — selects it…
        expect(marqueeHits(topo, { x: 390, y: 200, w: 20, h: 210 }, none, none, mid).shapeIds).toEqual(['L'])
        // …a box around the stored (unrotated) bar does not.
        expect(marqueeHits(topo, { x: 295, y: 295, w: 210, h: 20 }, none, none, mid).shapeIds).toEqual([])
    })
})

describe('lines in the topology service', () => {
    it('addShape("line-h") and addLine create a real line; legacy files migrate on load', () => {
        const svc = new TopologyService()
        load(svc, {
            annotations: [{ id: 'old', type: 'line-h', x: 100, y: 100, width: 120, height: 10, rotation: 90, fillColor: '#123', text: '' } as any],
        })
        const a = svc.topology.annotations![0]
        expect(a).toMatchObject({ id: 'old', type: 'line', x: 160, y: 45, width: 0, height: 120 })
        expect(a.rotation).toBeUndefined()
        expect(a.fillColor).toBeUndefined()
        const l = svc.addLine(0, 0, 50, 50, { arrowEnd: true })
        expect(l).toMatchObject({ type: 'line', x: 0, y: 0, width: 50, height: 50, lineStart: 'tl', arrowEnd: true })
        const h = svc.addShape('line-h', 0, 0, 120, 10)
        expect(h).toMatchObject({ type: 'line', width: 120, height: 0 })
    })

    it('duplicating a line keeps its shape and direction', () => {
        const svc = new TopologyService()
        load(svc, {})
        const l = svc.addLine(100, 0, 0, 100)
        const id = svc.duplicateAnnotation(l, 20, 20)
        const c = svc.topology.annotations!.find(a => a.id === id)!
        expect(c).toMatchObject({ x: 20, y: 20, width: 100, height: 100, lineStart: 'tr' })
    })
})

describe('groups and step order', () => {
    it('groupItems / ungroupItems tag and untag devices and shapes in one undo step', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a'), node('b'), node('c')], annotations: [{ id: 's', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 } as any] })
        const before = svc.topology
        const gid = svc.groupItems(['a', 'b'], ['s'])!
        expect(svc.topology.nodes.map(n => n.groupId)).toEqual([gid, gid, undefined])
        expect(svc.topology.annotations![0].groupId).toBe(gid)
        expect(svc.groupItems(['c'], [])).toBeNull()                 // one item is not a group
        expect(svc.ungroupItems(['a'], ['s'])).toBe(2)
        expect(svc.topology.nodes.map(n => n.groupId)).toEqual([undefined, gid, undefined])
        svc.undo(); svc.undo()
        expect(svc.topology).toBe(before)
    })

    it('copies form a new group; a lone copy leaves the group', () => {
        const svc = new TopologyService()
        load(svc, { annotations: [
            { id: 'x', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, groupId: 'G' } as any,
            { id: 'y', type: 'rectangle', x: 20, y: 0, width: 10, height: 10, groupId: 'G' } as any,
        ] })
        const x2 = svc.duplicateAnnotation(svc.topology.annotations![0], 5, 5)
        const y2 = svc.duplicateAnnotation(svc.topology.annotations![1], 5, 5)
        svc.regroupCopies([], [x2, y2])
        const g = (id: string) => svc.topology.annotations!.find(a => a.id === id)!.groupId
        expect(g(x2)).toBe(g(y2))
        expect(g(x2)).not.toBe('G')
        const lone = svc.duplicateAnnotation(svc.topology.annotations![0], 9, 9)
        svc.regroupCopies([], [lone])
        expect(g(lone)).toBeUndefined()
        expect(g('x')).toBe('G')
    })

    it('reorderAnnotations / reorderNodes step one layer', () => {
        const svc = new TopologyService()
        load(svc, { nodes: [node('a'), node('b'), node('c')], annotations: ['p', 'q', 'r'].map(id => ({ id, type: 'rectangle', x: 0, y: 0, width: 1, height: 1 }) as any) })
        svc.reorderAnnotations(['p'], 'forward')
        expect(svc.topology.annotations!.map(a => a.id).join('')).toBe('qpr')
        svc.reorderNodes(['c'], 'backward')
        expect(svc.topology.nodes.map(n => n.id).join('')).toBe('acb')
        const snap = svc.topology
        svc.reorderNodes(['a'], 'backward')                           // already at the back
        expect(svc.topology).toBe(snap)
    })
})
