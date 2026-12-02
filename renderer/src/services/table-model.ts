// ═══════════════════════════════════════════════════════════════════════════════
// Table view model — nodes / ports / links as spreadsheet rows.
//
// Pure functions (no Angular) so the grid component stays thin and the
// validation + paste logic is unit-tested:
//   buildTable()      → columns + rows (display strings) for one entity
//   planCellEdits()   → validate a batch of {row, col, text} edits into
//                       per-node / per-port / per-link change sets
//   parseClipboard()  → TSV (Excel / Sheets / our own copy) → string[][]
//   planPaste()       → place a pasted grid at the active cell / fill a range
//   toTsv()           → copy a range back out
// ═══════════════════════════════════════════════════════════════════════════════

import {
    NODE_ROLE_META, NodePort, PortSpeed, Topology, TopologyLink, TopologyNode,
} from '../api/interfaces'
import { isValidIPv4, isValidIPv6, isValidMgmtAddress } from './address-validators'

export type TableEntity = 'nodes' | 'ports' | 'links'

export type ColumnKind = 'text' | 'int' | 'enum' | 'bool'

export interface TableColumn {
    key: string
    label: string
    width: number
    editable: boolean
    kind: ColumnKind
    /** Allowed values for enum columns ('' = clear, when allowed). */
    options?: string[]
    hint?: string
}

export interface TableRow {
    /** nodes: node id · ports: `${nodeId}/${portId}` · links: link id */
    id: string
    nodeId?: string
    portId?: string
    linkId?: string
    /** Node ids this row involves (for "select on canvas" / "only selected"). */
    nodeIds: string[]
    cells: Record<string, string>
}

export interface CellEdit { rowId: string; col: string; text: string }

export interface CellError { rowId: string; col: string; message: string }

export interface TableEditPlan {
    nodes: Map<string, Partial<TopologyNode>>
    /** nodeId → portId → changes */
    ports: Map<string, Map<string, Partial<NodePort>>>
    links: Map<string, Partial<TopologyLink>>
    /** Cells that will actually change. */
    changed: number
    errors: CellError[]
}

const SPEEDS: PortSpeed[] = ['10M', '100M', '1G', '2.5G', '5G', '10G', '25G', '40G', '50G', '100G', '200G', '400G', '800G']
const ROLES = Object.keys(NODE_ROLE_META)

// ─── Columns ──────────────────────────────────────────────────────────────────

const c = (key: string, label: string, width: number, kind: ColumnKind = 'text', extra: Partial<TableColumn> = {}): TableColumn =>
    ({ key, label, width, kind, editable: true, ...extra })
const ro = (key: string, label: string, width: number): TableColumn =>
    ({ key, label, width, kind: 'text', editable: false })

export const TABLE_COLUMNS: Record<TableEntity, TableColumn[]> = {
    nodes: [
        c('label', 'Hostname', 170, 'text', { hint: 'Must be unique' }),
        ro('type', 'Type', 90),
        c('role', 'Role', 100, 'enum', { options: ['', ...ROLES] }),
        c('vendor', 'Vendor', 100),
        c('model', 'Model', 120),
        c('mgmtIp', 'Mgmt IP', 130, 'text', { hint: 'IPv4, IPv6 or hostname' }),
        c('sshPort', 'SSH port', 70, 'int'),
        c('sshUsername', 'SSH user', 100),
        c('loopbackIp', 'Loopback', 130, 'text', { hint: 'IPv4; /32 added when omitted' }),
        c('loopbackIpv6', 'Loopback v6', 150, 'text', { hint: 'IPv6; /128 added when omitted' }),
        c('asn', 'ASN', 80, 'int'),
        c('overlayAsn', 'Overlay ASN', 90, 'int'),
        c('ospfArea', 'OSPF area', 75, 'int'),
        c('isisLevel', 'IS-IS', 60, 'enum', { options: ['', '1', '2', '12'] }),
        c('nodeSid', 'Node SID', 75, 'int'),
        c('image', 'Image', 150),
        c('serialNumber', 'Serial', 110),
        c('description', 'Description', 200),
        ro('portCount', 'Ports', 55),
        ro('status', 'Status', 75),
    ],
    ports: [
        ro('device', 'Device', 150),
        c('label', 'Interface', 120, 'text', { hint: 'Unique per device' }),
        c('enabled', 'Enabled', 65, 'bool', { options: ['yes', 'no'] }),
        c('speed', 'Speed', 70, 'enum', { options: ['', ...SPEEDS] }),
        c('ipAddress', 'IPv4', 140, 'text', { hint: 'a.b.c.d/len' }),
        c('ipv6Address', 'IPv6', 170, 'text', { hint: 'addr/len' }),
        c('vlanMode', 'Mode', 70, 'enum', { options: ['', 'access', 'trunk'] }),
        c('vlan', 'VLAN', 60, 'int'),
        c('trunkNativeVlan', 'Native', 60, 'int'),
        c('trunkAllowedVlans', 'Allowed VLANs', 130, 'text', { hint: 'e.g. 100,200,300-400' }),
        c('description', 'Description', 200),
        ro('peer', 'Connected to', 190),
    ],
    links: [
        ro('aDevice', 'A device', 140),
        ro('aPort', 'A port', 100),
        c('aIp', 'A IPv4', 135, 'text', { hint: 'Written to the A-side port' }),
        ro('bDevice', 'B device', 140),
        ro('bPort', 'B port', 100),
        c('bIp', 'B IPv4', 135, 'text', { hint: 'Written to the B-side port' }),
        c('status', 'State', 60, 'enum', { options: ['up', 'down'] }),
        c('bandwidth', 'Mbps', 70, 'int'),
        c('latency', 'Latency ms', 80, 'int'),
        c('packetLoss', 'Loss %', 60, 'int'),
        c('routing', 'Path', 90, 'enum', { options: ['', 'curved', 'straight', 'orthogonal'] }),
        c('notes', 'Notes', 200),
    ],
}

// ─── Rows ─────────────────────────────────────────────────────────────────────

const str = (v: unknown): string => (v === undefined || v === null) ? '' : String(v)

export function buildTable (topo: Topology, entity: TableEntity): { columns: TableColumn[]; rows: TableRow[] } {
    const columns = TABLE_COLUMNS[entity]
    const nodeById = new Map(topo.nodes.map(n => [n.id, n]))
    const rows: TableRow[] = []

    if (entity === 'nodes') {
        for (const n of topo.nodes) {
            rows.push({
                id: n.id,
                nodeId: n.id,
                nodeIds: [n.id],
                cells: {
                    label: n.label,
                    type: n.type,
                    role: str(n.role),
                    vendor: str(n.vendor),
                    model: str(n.model),
                    mgmtIp: str(n.mgmtIp),
                    sshPort: str(n.sshPort),
                    sshUsername: str(n.sshUsername),
                    loopbackIp: str(n.loopbackIp),
                    loopbackIpv6: str(n.loopbackIpv6),
                    asn: str(n.asn),
                    overlayAsn: str(n.overlayAsn),
                    ospfArea: str(n.ospfArea),
                    isisLevel: str(n.isisLevel),
                    nodeSid: str(n.nodeSid),
                    image: str(n.image),
                    serialNumber: str(n.serialNumber),
                    description: str(n.description),
                    portCount: String(n.ports.length),
                    status: n.status,
                },
            })
        }
    } else if (entity === 'ports') {
        // Peer lookup: "nodeId/portId" → "peer-host:peer-port"
        const peer = new Map<string, string>()
        const portLabel = (nid: string, pid: string): string =>
            nodeById.get(nid)?.ports.find(p => p.id === pid)?.label ?? '?'
        for (const l of topo.links) {
            const a = nodeById.get(l.sourceNodeId)
            const b = nodeById.get(l.targetNodeId)
            if (!a || !b) { continue }
            peer.set(`${a.id}/${l.sourcePortId}`, `${b.label}:${portLabel(b.id, l.targetPortId)}`)
            peer.set(`${b.id}/${l.targetPortId}`, `${a.label}:${portLabel(a.id, l.sourcePortId)}`)
        }
        for (const n of topo.nodes) {
            for (const p of n.ports) {
                const id = `${n.id}/${p.id}`
                rows.push({
                    id,
                    nodeId: n.id,
                    portId: p.id,
                    nodeIds: [n.id],
                    cells: {
                        device: n.label,
                        label: p.label,
                        enabled: p.enabled === false ? 'no' : 'yes',
                        speed: str(p.speed),
                        ipAddress: str(p.ipAddress),
                        ipv6Address: str(p.ipv6Address),
                        vlanMode: str(p.vlanMode),
                        vlan: str(p.vlan),
                        trunkNativeVlan: str(p.trunkNativeVlan),
                        trunkAllowedVlans: str(p.trunkAllowedVlans),
                        description: str(p.description),
                        peer: peer.get(id) ?? '',
                    },
                })
            }
        }
    } else {
        for (const l of topo.links) {
            const a = nodeById.get(l.sourceNodeId)
            const b = nodeById.get(l.targetNodeId)
            // Shape-ended links (to a rectangle) have no ports to show.
            if (!a || !b) { continue }
            const ap = a.ports.find(p => p.id === l.sourcePortId)
            const bp = b.ports.find(p => p.id === l.targetPortId)
            rows.push({
                id: l.id,
                linkId: l.id,
                nodeIds: [a.id, b.id],
                cells: {
                    aDevice: a.label,
                    aPort: ap?.label ?? '?',
                    aIp: str(ap?.ipAddress),
                    bDevice: b.label,
                    bPort: bp?.label ?? '?',
                    bIp: str(bp?.ipAddress),
                    status: l.status === 'down' ? 'down' : 'up',
                    bandwidth: str(l.bandwidth),
                    latency: str(l.latency),
                    packetLoss: str(l.packetLoss),
                    routing: str(l.routing),
                    notes: str(l.notes),
                },
            })
        }
    }
    return { columns, rows }
}

// ─── Validation ───────────────────────────────────────────────────────────────

type Parsed = { value: unknown } | { error: string }

function parseInt_ (t: string, min: number, max: number): Parsed {
    if (!/^-?\d+$/.test(t)) { return { error: 'must be a whole number' } }
    const n = Number(t)
    if (n < min || n > max) { return { error: `must be ${min}–${max}` } }
    return { value: n }
}

function parseCidr4 (t: string, defaultLen?: number): Parsed {
    const [ip, len, extra] = t.split('/')
    if (extra !== undefined || !isValidIPv4(ip)) { return { error: 'not an IPv4 address' } }
    if (len === undefined) {
        return defaultLen === undefined ? { error: 'needs a prefix length, e.g. /31' } : { value: `${ip}/${defaultLen}` }
    }
    if (!/^\d+$/.test(len) || Number(len) > 32) { return { error: 'prefix length must be 0–32' } }
    return { value: `${ip}/${Number(len)}` }
}

function parseCidr6 (t: string, defaultLen?: number): Parsed {
    const slash = t.lastIndexOf('/')
    const ip = slash === -1 ? t : t.slice(0, slash)
    const len = slash === -1 ? undefined : t.slice(slash + 1)
    if (!isValidIPv6(ip) || ip.includes('[') || ip.includes('%')) { return { error: 'not an IPv6 address' } }
    if (len === undefined) {
        return defaultLen === undefined ? { error: 'needs a prefix length, e.g. /127' } : { value: `${ip}/${defaultLen}` }
    }
    if (!/^\d+$/.test(len) || Number(len) > 128) { return { error: 'prefix length must be 0–128' } }
    return { value: `${ip}/${Number(len)}` }
}

function parseVlanList (t: string): Parsed {
    const parts = t.replace(/\s+/g, '').split(',')
    for (const p of parts) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(p)
        if (!m) { return { error: 'use ids and ranges, e.g. 100,200,300-400' } }
        const a = Number(m[1]); const b = m[2] ? Number(m[2]) : a
        if (a < 1 || b > 4094 || b < a) { return { error: 'VLAN ids must be 1–4094' } }
    }
    return { value: parts.join(',') }
}

const BOOL_TRUE = new Set(['yes', 'y', 'true', '1', 'on', 'up', 'enabled'])
const BOOL_FALSE = new Set(['no', 'n', 'false', '0', 'off', 'down', 'disabled'])

/**
 * Turn a cell's text into the stored value. `undefined` = clear the field.
 * Enum matching is case-insensitive and returns the canonical spelling.
 */
export function parseCell (entity: TableEntity, col: TableColumn, raw: string): Parsed {
    const t = raw.trim()
    if (col.kind === 'bool') {
        const k = t.toLowerCase()
        if (BOOL_TRUE.has(k)) { return { value: true } }
        if (BOOL_FALSE.has(k)) { return { value: false } }
        return { error: 'use yes or no' }
    }
    if (col.kind === 'enum') {
        const hit = col.options!.find(o => o.toLowerCase() === t.toLowerCase())
        if (hit === undefined) {
            const opts = col.options!.filter(Boolean)
            return { error: `one of ${opts.slice(0, 8).join(', ')}${opts.length > 8 ? ', …' : ''}` }
        }
        if (hit === '') { return { value: undefined } }
        return { value: col.key === 'isisLevel' ? Number(hit) : hit }
    }
    if (!t) {
        if (entity === 'nodes' && col.key === 'label') { return { error: 'hostname cannot be empty' } }
        if (entity === 'ports' && col.key === 'label') { return { error: 'interface name cannot be empty' } }
        return { value: undefined }
    }
    switch (col.key) {
        case 'sshPort': return parseInt_(t, 1, 65535)
        case 'asn': case 'overlayAsn': return parseInt_(t, 1, 4294967295)
        case 'ospfArea': return parseInt_(t, 0, 4294967295)
        case 'nodeSid': return parseInt_(t, 0, 1048575)
        case 'vlan': case 'trunkNativeVlan': return parseInt_(t, 1, 4094)
        case 'bandwidth': return parseInt_(t, 1, 10_000_000)
        case 'latency': return parseInt_(t, 0, 100_000)
        case 'packetLoss': return parseInt_(t, 0, 100)
        case 'mgmtIp': return isValidMgmtAddress(t) ? { value: t } : { error: 'not an IP address or hostname' }
        case 'loopbackIp': return parseCidr4(t, 32)
        case 'loopbackIpv6': return parseCidr6(t, 128)
        case 'ipAddress': case 'aIp': case 'bIp': return parseCidr4(t)
        case 'ipv6Address': return parseCidr6(t)
        case 'trunkAllowedVlans': return parseVlanList(t)
        default: return { value: t }
    }
}

// ─── Edit planning ────────────────────────────────────────────────────────────

/**
 * Validate a batch of cell edits (typed, pasted or cleared) into change sets
 * the TopologyService applies as one undo step. Invalid cells are reported
 * and skipped; the rest still apply. Cells whose value doesn't change are
 * dropped so a paste of identical data is a no-op.
 */
export function planCellEdits (topo: Topology, entity: TableEntity, edits: CellEdit[]): TableEditPlan {
    const plan: TableEditPlan = { nodes: new Map(), ports: new Map(), links: new Map(), changed: 0, errors: [] }
    const cols = new Map(TABLE_COLUMNS[entity].map(col => [col.key, col]))
    const nodeById = new Map(topo.nodes.map(n => [n.id, n]))
    const linkById = new Map(topo.links.map(l => [l.id, l]))
    const err = (e: CellEdit, message: string): void => { plan.errors.push({ rowId: e.rowId, col: e.col, message }) }

    const setPort = (nodeId: string, portId: string, key: keyof NodePort, value: unknown): boolean => {
        const port = nodeById.get(nodeId)?.ports.find(p => p.id === portId)
        if (!port) { return false }
        const pending = plan.ports.get(nodeId)?.get(portId)
        const current = pending && key in pending ? (pending as any)[key] : port[key]
        if (current === value) { return false }
        if (!plan.ports.has(nodeId)) { plan.ports.set(nodeId, new Map()) }
        const m = plan.ports.get(nodeId)!
        m.set(portId, { ...(m.get(portId) ?? {}), [key]: value })
        return true
    }

    for (const e of edits) {
        const col = cols.get(e.col)
        if (!col) { continue }
        if (!col.editable) { continue }
        const parsed = parseCell(entity, col, e.text)
        if ('error' in parsed) { err(e, `${col.label}: ${parsed.error}`); continue }
        const value = parsed.value

        if (entity === 'nodes') {
            const n = nodeById.get(e.rowId)
            if (!n) { continue }
            if ((n as any)[col.key] === value && !plan.nodes.get(n.id)?.hasOwnProperty(col.key)) { continue }
            plan.nodes.set(n.id, { ...(plan.nodes.get(n.id) ?? {}), [col.key]: value })
            plan.changed++
        } else if (entity === 'ports') {
            const [nodeId, portId] = e.rowId.split('/')
            if (setPort(nodeId, portId, col.key as keyof NodePort, value)) { plan.changed++ }
        } else {
            const l = linkById.get(e.rowId)
            if (!l) { continue }
            if (col.key === 'aIp' || col.key === 'bIp') {
                const [nid, pid] = col.key === 'aIp' ? [l.sourceNodeId, l.sourcePortId] : [l.targetNodeId, l.targetPortId]
                if (setPort(nid, pid, 'ipAddress', value)) { plan.changed++ }
                continue
            }
            const current = col.key === 'status' ? (l.status === 'down' ? 'down' : 'up') : (l as any)[col.key]
            if (current === value) { continue }
            plan.links.set(l.id, { ...(plan.links.get(l.id) ?? {}), [col.key]: value })
            plan.changed++
        }
    }

    _checkUniqueHostnames(topo, entity, plan)
    _checkUniquePortNames(topo, plan)
    // Count what survives (an A→B→A edit in one batch nets to a field set).
    plan.changed = [...plan.nodes.values(), ...plan.links.values()].reduce((s, ch) => s + Object.keys(ch).length, 0)
        + [...plan.ports.values()].reduce((s, m) => s + [...m.values()].reduce((t, ch) => t + Object.keys(ch).length, 0), 0)
    return plan
}

/** Hostnames must stay unique after the edit — drop the clashing renames. */
function _checkUniqueHostnames (topo: Topology, entity: TableEntity, plan: TableEditPlan): void {
    if (entity !== 'nodes') { return }
    const finalName = new Map(topo.nodes.map(n => [n.id, (plan.nodes.get(n.id)?.label ?? n.label) as string]))
    const count = new Map<string, number>()
    for (const name of finalName.values()) { const k = name.toLowerCase(); count.set(k, (count.get(k) ?? 0) + 1) }
    for (const [id, changes] of plan.nodes) {
        if (changes.label === undefined) { continue }
        if ((count.get(changes.label.toLowerCase()) ?? 0) > 1) {
            plan.errors.push({ rowId: id, col: 'label', message: `Hostname: "${changes.label}" is already used` })
            delete changes.label
            if (!Object.keys(changes).length) { plan.nodes.delete(id) }
        }
    }
}

/** Interface names must stay unique within a device. */
function _checkUniquePortNames (topo: Topology, plan: TableEditPlan): void {
    for (const [nodeId, ports] of plan.ports) {
        const node = topo.nodes.find(n => n.id === nodeId)
        if (!node) { continue }
        const finalName = new Map(node.ports.map(p => [p.id, (ports.get(p.id)?.label ?? p.label)]))
        const count = new Map<string, number>()
        for (const name of finalName.values()) { const k = name.toLowerCase(); count.set(k, (count.get(k) ?? 0) + 1) }
        for (const [portId, changes] of ports) {
            if (changes.label === undefined) { continue }
            if ((count.get(changes.label.toLowerCase()) ?? 0) > 1) {
                plan.errors.push({ rowId: `${nodeId}/${portId}`, col: 'label', message: `Interface: "${changes.label}" already exists on ${node.label}` })
                delete changes.label
                if (!Object.keys(changes).length) { ports.delete(portId) }
            }
        }
        if (!ports.size) { plan.ports.delete(nodeId) }
    }
}

/** Apply a plan to a topology snapshot (pure — the service wraps this in one patch). */
export function applyTablePlan (topo: Topology, plan: TableEditPlan): Pick<Topology, 'nodes' | 'links'> {
    const nodes = topo.nodes.map(n => {
        const nc = plan.nodes.get(n.id)
        const pc = plan.ports.get(n.id)
        if (!nc && !pc) { return n }
        const next: any = { ...n, ...(nc ?? {}) }
        if (nc) { for (const [k, v] of Object.entries(nc)) { if (v === undefined) { delete next[k] } } }
        if (pc) {
            next.ports = n.ports.map(p => {
                const ch = pc.get(p.id)
                if (!ch) { return p }
                const np: any = { ...p, ...ch }
                for (const [k, v] of Object.entries(ch)) { if (v === undefined) { delete np[k] } }
                return np
            })
        }
        return next as TopologyNode
    })
    const links = plan.links.size
        ? topo.links.map(l => {
            const ch = plan.links.get(l.id)
            if (!ch) { return l }
            const nl: any = { ...l, ...ch }
            for (const [k, v] of Object.entries(ch)) { if (v === undefined) { delete nl[k] } }
            return nl as TopologyLink
        })
        : topo.links
    return { nodes, links }
}

// ─── Clipboard ────────────────────────────────────────────────────────────────

/**
 * Parse tab-separated clipboard text (Excel, Google Sheets, Numbers, or our
 * own copy). Quoted cells may contain tabs, newlines and "" escapes. A
 * trailing newline doesn't make an extra empty row.
 */
export function parseClipboard (text: string): string[][] {
    const rows: string[][] = []
    let row: string[] = []
    let cell = ''
    let i = 0
    let quoted = false
    let atCellStart = true
    const s = text.replace(/\r\n?/g, '\n')
    while (i < s.length) {
        const ch = s[i]
        if (quoted) {
            if (ch === '"' && s[i + 1] === '"') { cell += '"'; i += 2; continue }
            if (ch === '"') { quoted = false; i++; continue }
            cell += ch; i++; continue
        }
        if (ch === '"' && atCellStart) { quoted = true; atCellStart = false; i++; continue }
        if (ch === '\t') { row.push(cell); cell = ''; atCellStart = true; i++; continue }
        if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; atCellStart = true; i++; continue }
        cell += ch; atCellStart = false; i++
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
    return rows
}

const needsQuote = (v: string): boolean => /[\t\n"]/.test(v)

export function toTsv (grid: string[][]): string {
    return grid.map(r => r.map(v => needsQuote(v) ? `"${v.replace(/"/g, '""')}"` : v).join('\t')).join('\n')
}

export interface CellRange { r0: number; c0: number; r1: number; c1: number }

export function normRange (r: CellRange): CellRange {
    return { r0: Math.min(r.r0, r.r1), r1: Math.max(r.r0, r.r1), c0: Math.min(r.c0, r.c1), c1: Math.max(r.c0, r.c1) }
}

export interface PastePlan { edits: CellEdit[]; skippedReadOnly: number; clipped: number }

/**
 * Where a pasted grid lands:
 *  - one value + a multi-cell selection → fill every selected cell
 *  - a grid whose size divides the selection evenly → tile it (fill down a
 *    pattern), like spreadsheets do
 *  - otherwise → place at the selection's top-left; what runs off the
 *    table's edge is counted as clipped
 * Read-only columns are skipped (counted), never written.
 */
export function planPaste (
    rows: TableRow[], columns: TableColumn[], sel: CellRange, grid: string[][],
): PastePlan {
    const out: PastePlan = { edits: [], skippedReadOnly: 0, clipped: 0 }
    if (!grid.length || !rows.length) { return out }
    const s = normRange(sel)
    const gh = grid.length
    const gw = Math.max(...grid.map(r => r.length))
    const sh = s.r1 - s.r0 + 1
    const sw = s.c1 - s.c0 + 1
    const tile = (sh > 1 || sw > 1) && sh % gh === 0 && sw % gw === 0
    const h = tile ? sh : gh
    const w = tile ? sw : gw
    for (let dr = 0; dr < h; dr++) {
        for (let dc = 0; dc < w; dc++) {
            const text = grid[dr % gh][dc % gw]
            if (text === undefined) { continue }
            const r = s.r0 + dr
            const cIdx = s.c0 + dc
            if (r >= rows.length || cIdx >= columns.length) { out.clipped++; continue }
            const col = columns[cIdx]
            if (!col.editable) { out.skippedReadOnly++; continue }
            out.edits.push({ rowId: rows[r].id, col: col.key, text })
        }
    }
    return out
}

// ─── Sort / filter ────────────────────────────────────────────────────────────

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Filter: every whitespace-separated term must appear in some cell. A term
 * like `vendor:juniper` (column key or label, case-insensitive) matches one
 * column only.
 */
export function filterRows (rows: TableRow[], columns: TableColumn[], query: string): TableRow[] {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) { return rows }
    const colFor = (name: string): TableColumn | undefined =>
        columns.find(col => col.key.toLowerCase() === name || col.label.toLowerCase().replace(/\s+/g, '') === name)
    const parsed = terms.map(t => {
        const i = t.indexOf(':')
        if (i > 0) {
            const col = colFor(t.slice(0, i))
            if (col) { return { col, text: t.slice(i + 1) } }
        }
        return { col: undefined as TableColumn | undefined, text: t }
    })
    return rows.filter(r => parsed.every(({ col, text }) =>
        col
            ? (r.cells[col.key] ?? '').toLowerCase().includes(text)
            : columns.some(cc => (r.cells[cc.key] ?? '').toLowerCase().includes(text)),
    ))
}

export function sortRows (rows: TableRow[], key: string | null, dir: 1 | -1): TableRow[] {
    if (!key) { return rows }
    return [...rows].sort((a, b) => {
        const av = a.cells[key] ?? ''
        const bv = b.cells[key] ?? ''
        // Empty cells last regardless of direction.
        if (!av !== !bv) { return av ? -1 : 1 }
        return collator.compare(av, bv) * dir
    })
}
