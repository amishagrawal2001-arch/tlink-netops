// Devices → Layout → Radial: hub in the centre, neighbours on a ring.
jest.mock('@angular/core', () => ({ Injectable: () => (t: any) => t }))

// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'

describe('relayoutAll("radial")', () => {
    it('puts the most-connected node in the middle and the rest at equal distance', () => {
        const svc = new TopologyService()
        const node = (id: string) => ({ id, label: id, type: 'switch', x: 0, y: 0, status: 'stopped', ports: [] })
        const link = (id: string, a: string, b: string) => ({ id, sourceNodeId: a, targetNodeId: b, sourcePortId: '', targetPortId: '' })
        svc.importJSON(JSON.stringify({
            id: 't', name: 't', createdAt: '', updatedAt: '',
            nodes: ['hub', 's1', 's2', 's3', 's4'].map(node),
            links: [link('a', 'hub', 's1'), link('b', 'hub', 's2'), link('c', 'hub', 's3'), link('d', 'hub', 's4')],
        }))
        const r = svc.relayoutAll('radial')
        expect(r.moved).toBeGreaterThan(0)
        const nodes = svc.topology.nodes
        const hub = nodes.find(n => n.id === 'hub')!
        const dists = nodes.filter(n => n.id !== 'hub').map(n => Math.hypot(n.x - hub.x, n.y - hub.y))
        expect(Math.max(...dists) - Math.min(...dists)).toBeLessThan(1)
        expect(Math.min(...dists)).toBeGreaterThan(50)
        const cx = nodes.reduce((s, n) => s + n.x, 0) / nodes.length
        const cy = nodes.reduce((s, n) => s + n.y, 0) / nodes.length
        expect(Math.hypot(hub.x - cx, hub.y - cy)).toBeLessThan(1)
    })
})
