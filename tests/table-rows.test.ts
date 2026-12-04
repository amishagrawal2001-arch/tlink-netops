// Table View: add / delete whole rows (one undo step each).
jest.mock('@angular/core', () => ({ Injectable: () => (t: any) => t }))

// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'

function setup (): TopologyService {
    const svc = new TopologyService()
    const port = (id: string, label: string) => ({ id, label, enabled: true })
    svc.importJSON(JSON.stringify({
        id: 't', name: 't', createdAt: '', updatedAt: '',
        nodes: [
            { id: 'a', label: 'leaf-1', type: 'switch', vendor: 'Juniper', x: 100, y: 100, status: 'stopped', ports: [port('et0', 'et-0/0/0'), port('et1', 'et-0/0/1')] },
            { id: 'b', label: 'leaf-2', type: 'switch', vendor: 'Arista', x: 300, y: 100, status: 'stopped', ports: [port('eth1', 'Ethernet1')] },
            { id: 'c', label: 'spine', type: 'switch', x: 200, y: 0, status: 'stopped', ports: [] },
        ],
        links: [
            { id: 'l1', sourceNodeId: 'a', targetNodeId: 'b', sourcePortId: 'et0', targetPortId: 'eth1' },
            { id: 'l2', sourceNodeId: 'a', targetNodeId: 'c', sourcePortId: 'et1', targetPortId: '' },
        ],
        annotations: [{ id: 'z', type: 'zone', x: 0, y: 0, width: 400, height: 200, zoneNodeIds: ['a', 'b'] }],
    }))
    return svc
}

describe('table rows', () => {
    it('deleting devices removes their links and zone membership, in one undo step', () => {
        const svc = setup()
        expect(svc.deleteTableRows('nodes', ['a'])).toEqual({ rows: 1, links: 2 })
        expect(svc.topology.nodes.map(n => n.id)).toEqual(['b', 'c'])
        expect(svc.topology.links).toEqual([])
        expect(svc.topology.annotations![0].zoneNodeIds).toEqual(['b'])
        svc.undo()
        expect(svc.topology.nodes.length).toBe(3)
        expect(svc.topology.links.length).toBe(2)
    })

    it('deleting interfaces removes the links on them only', () => {
        const svc = setup()
        expect(svc.deleteTableRows('ports', ['a/et0'])).toEqual({ rows: 1, links: 1 })
        expect(svc.topology.nodes[0].ports.map(p => p.id)).toEqual(['et1'])
        expect(svc.topology.links.map(l => l.id)).toEqual(['l2'])
    })

    it('deleting links', () => {
        const svc = setup()
        expect(svc.deleteTableRows('links', ['l1', 'nope'])).toEqual({ rows: 1, links: 0 })
        expect(svc.topology.links.map(l => l.id)).toEqual(['l2'])
    })

    it('adds a device to the right of the others', () => {
        const svc = setup()
        const id = svc.addTableRow('nodes')!
        const n = svc.topology.nodes.find(x => x.id === id)!
        expect(n.x).toBe(480)
        expect(n.y).toBe(0)
    })

    it('adds an interface named for the device\'s vendor, skipping taken names', () => {
        const svc = setup()
        expect(svc.addTableRow('ports', 'a')).toBe('a/et2')
        expect(svc.topology.nodes[0].ports.at(-1)!.label).toBe('et-0/0/2')
        expect(svc.addTableRow('ports', 'b')).toBe('b/eth2')
        expect(svc.topology.nodes[1].ports.at(-1)!.label).toBe('Ethernet2')
        expect(svc.addTableRow('ports', 'missing')).toBeNull()
    })
})
