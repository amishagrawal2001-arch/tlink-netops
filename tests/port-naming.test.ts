// Renaming generated port names when a device's vendor changes.
jest.mock('@angular/core', () => ({ Injectable: () => (t: any) => t }))

// eslint-disable-next-line import/first
import { generatePort, relabelPortsForVendor, vendorKey } from '../renderer/src/services/port-naming'
// eslint-disable-next-line import/first
import { TopologyService } from '../renderer/src/services/topology.service'

const juniperPorts = (n: number) => Array.from({ length: n }, (_, i) => ({ ...generatePort('juniper', i), enabled: true }))

describe('port naming', () => {
    it('normalises free-form vendor names', () => {
        expect(['Juniper', 'Juniper Networks', 'ARISTA', 'cisco', '', 'Acme'].map(vendorKey)).toEqual(['juniper', 'juniper', 'arista', 'cisco', '', 'acme'])
    })

    it('renames generated names to the new vendor and keeps ids', () => {
        const ports = juniperPorts(3)
        const r = relabelPortsForVendor(ports, 'Juniper', 'Arista', 'switch')
        expect(r.renamed).toBe(3)
        expect(r.ports.map(p => p.label)).toEqual(['Ethernet1', 'Ethernet2', 'Ethernet3'])
        expect(r.ports.map(p => p.id)).toEqual(ports.map(p => p.id))
    })

    it('keeps real interface names from discovery', () => {
        const ports = [{ id: 'a', label: 'et-0/0/22', enabled: true }, { id: 'b', label: 'xe-0/0/1:2', enabled: true }, { id: 'c', label: 'et-0/0/1', enabled: true }]
        const r = relabelPortsForVendor(ports, 'Juniper', 'Arista', 'switch')
        // et-0/0/22 IS a generated name (index 22) — but xe-0/0/1:2 isn't.
        expect(r.ports.map(p => p.label)).toEqual(['Ethernet23', 'xe-0/0/1:2', 'Ethernet2'])
    })

    it('renames a switch\'s default ports (Fa0/1…) when it first gets a vendor', () => {
        const ports = [{ id: 'f0', label: 'Fa0/1', enabled: true }, { id: 'f1', label: 'Fa0/2', enabled: true }]
        expect(relabelPortsForVendor(ports, undefined, 'Juniper', 'switch').ports.map(p => p.label)).toEqual(['et-0/0/0', 'et-0/0/1'])
    })

    it('never creates duplicate labels', () => {
        const ports = [{ id: 'x', label: 'Ethernet1', enabled: true }, { id: 'y', label: 'et-0/0/0', enabled: true }]
        const r = relabelPortsForVendor(ports, 'Juniper', 'Arista', 'switch')
        expect(r.ports.map(p => p.label)).toEqual(['Ethernet1', 'et-0/0/0'])
    })

    it('does nothing when the vendor is unchanged (case-insensitive)', () => {
        const ports = juniperPorts(2)
        expect(relabelPortsForVendor(ports, 'juniper', 'Juniper Networks', 'switch').renamed).toBe(0)
    })

    it('TopologyService renames on vendor edits and links stay attached', () => {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify({
            id: 't', name: 't', createdAt: '', updatedAt: '',
            nodes: [
                { id: 'a', label: 'a', type: 'switch', vendor: 'Juniper', x: 0, y: 0, status: 'stopped', ports: juniperPorts(2) },
                { id: 'b', label: 'b', type: 'switch', vendor: 'Juniper', x: 0, y: 0, status: 'stopped', ports: juniperPorts(2) },
            ],
            links: [{ id: 'l', sourceNodeId: 'a', targetNodeId: 'b', sourcePortId: 'et0', targetPortId: 'et1' }],
        }))
        svc.updateNodeConfig('a', { vendor: 'Arista' })
        expect(svc.topology.nodes[0].ports.map(p => p.label)).toEqual(['Ethernet1', 'Ethernet2'])
        expect(svc.topology.links[0].sourcePortId).toBe('et0')
        svc.updateNodes([{ id: 'b', changes: { vendor: 'Cisco' } }], false)
        expect(svc.topology.nodes[1].ports.map(p => p.label)).toEqual(['Gi0/0', 'Gi0/1'])
        svc.undo()
        expect(svc.topology.nodes[1].ports.map(p => p.label)).toEqual(['et-0/0/0', 'et-0/0/1'])
    })

    it('never renames ports on a device mapped to real hardware', () => {
        const svc = new TopologyService()
        svc.importJSON(JSON.stringify({
            id: 't', name: 't', createdAt: '', updatedAt: '', links: [],
            nodes: [{ id: 'a', label: 'a', type: 'switch', vendor: 'Juniper', mapped: true, x: 0, y: 0, status: 'stopped', ports: juniperPorts(2) }],
        }))
        svc.updateNodeConfig('a', { vendor: 'Arista' })
        expect(svc.topology.nodes[0].ports.map(p => p.label)).toEqual(['et-0/0/0', 'et-0/0/1'])
    })
})
