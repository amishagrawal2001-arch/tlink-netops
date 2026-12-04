// ═════════════════════════════════════════════════════════════════════════════
// Vendor port naming — the generated interface names ("et-0/0/3",
// "Ethernet4", "Hu0/2"…) and renaming them when a device's vendor changes.
// ═════════════════════════════════════════════════════════════════════════════

import { DEFAULT_PORTS, NodePort, NodeType, PortSpeed } from '../api/interfaces'

const VENDOR_KEYS = ['juniper', 'sonic', 'arista', 'cisco', 'nokia', 'dell', 'hpe', 'huawei', 'mikrotik', 'extreme'] as const

/** Map a free-form vendor ("Juniper", "Juniper Networks", "ARISTA") to a naming key. */
export function vendorKey (vendor: string | undefined): string {
    const v = (vendor ?? '').trim().toLowerCase()
    if (!v) { return '' }
    return VENDOR_KEYS.find(k => v === k || v.startsWith(k)) ?? v
}

function ciscoPrefix (speed?: PortSpeed): { short: string; long: string } {
    switch (speed) {
        case '10M': case '100M': case '1G': return { short: 'gi', long: 'Gi' }
        case '2.5G': case '5G': case '10G': return { short: 'te', long: 'Te' }
        case '25G': return { short: 'twe', long: 'Twe' }
        case '40G': return { short: 'fo', long: 'Fo' }
        case '50G': case '100G': return { short: 'hu', long: 'Hu' }
        case '200G': case '400G': case '800G': return { short: 'fh', long: 'FH' }
        default: return { short: 'gi', long: 'Gi' }
    }
}

function huaweiPrefix (speed?: PortSpeed): { short: string; long: string } {
    switch (speed) {
        case '10M': case '100M': case '1G': return { short: 'ge', long: 'GE' }
        case '2.5G': case '5G': case '10G': return { short: '10ge', long: '10GE' }
        case '25G': return { short: '25ge', long: '25GE' }
        case '40G': return { short: '40ge', long: '40GE' }
        case '50G': case '100G': return { short: '100ge', long: '100GE' }
        case '200G': case '400G': case '800G': return { short: '400ge', long: '400GE' }
        default: return { short: 'ge', long: 'GE' }
    }
}

/** Generated port id + label for the Nth port of a vendor's device. */
export function generatePort (vendor: string | undefined, portIndex: number, speed?: PortSpeed): { id: string; label: string } {
    const p = portIndex
    switch (vendorKey(vendor)) {
        case 'juniper': return { id: `et${p}`, label: `et-0/0/${p}` }
        case 'sonic': return { id: `e${p * 4}`, label: `Ethernet${p * 4}` }
        case 'arista': return { id: `eth${p + 1}`, label: `Ethernet${p + 1}` }
        case 'cisco': { const cp = ciscoPrefix(speed); return { id: `${cp.short}${p}`, label: `${cp.long}0/${p}` } }
        case 'nokia': return { id: `p1/${p + 1}`, label: `1/1/c${p + 1}` }
        case 'dell': return { id: `eth${p + 1}`, label: `ethernet1/1/${p + 1}` }
        case 'hpe': return { id: `p${p + 1}`, label: `${p + 1}` }
        case 'huawei': { const hp = huaweiPrefix(speed); return { id: `${hp.short}${p}`, label: `${hp.long}0/0/${p}` } }
        case 'mikrotik': return { id: `sfp${p + 1}`, label: `sfp-sfpplus${p + 1}` }
        case 'extreme': return { id: `p${p + 1}`, label: `${p + 1}` }
        default: return { id: `e${p}`, label: `e0/${p}` }
    }
}

/**
 * Index of a port under the old naming scheme, or -1 when its label isn't
 * a generated one (e.g. a real interface name from discovery).
 * Checks the old vendor's generated names, then the device type's defaults.
 */
function generatedIndex (port: NodePort, slot: number, oldVendor: string | undefined, type: NodeType | undefined, maxIndex: number): number {
    for (let i = 0; i <= maxIndex; i++) {
        if (generatePort(oldVendor, i, port.speed).label === port.label) { return i }
    }
    const def = type ? DEFAULT_PORTS[type] : undefined
    if (def?.[slot]?.label === port.label && /\d/.test(port.label)) { return slot }
    return -1
}

/**
 * Rename ports for a vendor change. Only ports whose label is a generated
 * name under the OLD vendor (or the device type's default) are renamed —
 * real interface names (from discovery or typed by hand) are kept, since
 * they identify the physical port. Port ids never change, so links stay
 * attached. A rename that would clash with another port's label is skipped.
 */
export function relabelPortsForVendor (
    ports: NodePort[], oldVendor: string | undefined, newVendor: string | undefined, type?: NodeType,
): { ports: NodePort[]; renamed: number } {
    if (vendorKey(oldVendor) === vendorKey(newVendor)) { return { ports, renamed: 0 } }
    const maxIndex = Math.max(64, ports.length * 4)
    const plan = ports.map((p, slot) => {
        const i = generatedIndex(p, slot, oldVendor, type, maxIndex)
        return i < 0 ? null : generatePort(newVendor, i, p.speed).label
    })
    const kept = new Set(ports.filter((_, k) => plan[k] === null).map(p => p.label))
    const taken = new Set<string>()
    let renamed = 0
    const next = ports.map((p, k) => {
        const label = plan[k]
        if (!label || label === p.label || kept.has(label) || taken.has(label)) {
            taken.add(p.label)
            return p
        }
        taken.add(label)
        renamed++
        return { ...p, label }
    })
    return { ports: renamed ? next : ports, renamed }
}
