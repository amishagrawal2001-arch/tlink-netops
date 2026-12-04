import { Injectable } from '@angular/core'
import { radialLayout } from './layout-helpers'
import { generatePort, relabelPortsForVendor } from './port-naming'
import { BehaviorSubject, Observable, Subject } from 'rxjs'
import {
    Topology, TopologyNode, TopologyLink,
    NodeType, NodePort, NodeStatus, DEFAULT_PORTS,
    TopologyTemplate, DeviceInventoryRecord, DeviceMappingSummary, AutoAddressSummary, AutoLoopbackSummary,
    Annotation, AnnotationType, SwitchFamily, PortSpeed,
    BuilderConfig, BuilderNodeGroup, BuilderLinkRule, NodeRole, NODE_ROLE_META,
    VLAN_TEMPLATES, VlanDefinition,
    PreviewNode, PreviewLink, PreviewTopology,
    SERVICE_PROFILES, ServiceProfile, ServicePortRule,
    parseVlanList, NODE_W, NODE_H,
} from '../api/interfaces'
import { buildVendorStartupConfig, VendorConfigContext, BgpNeighbor, OspfInterface, IsisInterface } from './vendor-config-builder'
import { renderStagingConfig, mergeStaging } from './vendor-staging-builder'
import { encryptTopologySecrets, decryptTopologySecrets, getSecretsBridge } from './topology-secrets'
import { TableEditPlan, applyTablePlan } from './table-model'
import { legacyLineToPoints, lineFromPoints, stepOrder } from './shape-geometry'
import {
    normIp, ipToInt, intToIp, expandIPv6, formatIPv6WithOffset, parseBaseCidr,
    normText, keepOrIncoming, parseHostCidr,
} from './topology-helpers'

// Re-export helpers so existing consumers don't break
export {
    normIp, ipToInt, intToIp, expandIPv6, formatIPv6WithOffset, parseBaseCidr,
    normText, keepOrIncoming, parseHostCidr,
}

function uuid (): string {
    return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

const HISTORY_LIMIT = 50

@Injectable()
export class TopologyService {
    private _topology$     = new BehaviorSubject<Topology>(this._empty('Untitled Topology'))
    private _selectedNode$ = new BehaviorSubject<string | null>(null)
    private _selectedLink$ = new BehaviorSubject<string | null>(null)

    private _history: Topology[] = []
    private _future: Topology[]  = []
    private _saved$ = new Subject<void>()

    get topology$ (): Observable<Topology>        { return this._topology$.asObservable() }
    get selectedNode$ (): Observable<string|null> { return this._selectedNode$.asObservable() }
    get selectedLink$ (): Observable<string|null> { return this._selectedLink$.asObservable() }
    get topology (): Topology                     { return this._topology$.value }

    get canUndo (): boolean { return this._history.length > 0 }
    get canRedo (): boolean { return this._future.length > 0 }
    get saved$ (): Observable<void> { return this._saved$.asObservable() }

    notifySaved (): void { this._saved$.next() }

    renameTopology (name: string): void { this._patch({ name }) }

    updateDescription (description: string): void { this._patch({ description }) }

    // ── Undo coalescing ────────────────────────────────────────────────────
    // A "transaction" groups every _patch() between begin/end into ONE undo
    // step. The canvas opens one on mousedown and closes it on mouseup so a
    // drag (which patches on every mousemove) undoes in a single Cmd+Z
    // instead of flooding the 50-entry history. The pre-transaction state is
    // pushed lazily on the first patch, so a click that changes nothing
    // leaves no empty undo entry. Nested begin() calls are ref-counted.
    private _txDepth = 0
    private _txBase: Topology | null = null
    private _txDirty = false

    beginTransaction (): void {
        if (this._txDepth++ === 0) {
            this._txBase = this._topology$.value
            this._txDirty = false
        }
    }

    endTransaction (): void {
        if (this._txDepth === 0) { return }
        if (--this._txDepth === 0) {
            this._txBase = null
            this._txDirty = false
        }
    }

    /** Run `fn` as a single undo step. */
    transaction<T> (fn: () => T): T {
        this.beginTransaction()
        try { return fn() } finally { this.endTransaction() }
    }

    undo (): void {
        this._abortTransaction()
        if (!this._history.length) { return }
        this._future.push(this._topology$.value)
        this._topology$.next(this._history.pop()!)
    }

    redo (): void {
        this._abortTransaction()
        if (!this._future.length) { return }
        this._history.push(this._topology$.value)
        this._topology$.next(this._future.pop()!)
    }

    // ── Node CRUD ──────────────────────────────────────────────────────────

    addNode (type: NodeType, x: number, y: number): TopologyNode {
        const count = this.topology.nodes.filter(n => n.type === type).length
        const label = type === 'host'
            ? `Host-Port-${count + 1}`
            : type === 'bridge'
                ? `Bridge-${count + 1}`
                : `${type.charAt(0).toUpperCase() + type.slice(1)}-${count + 1}`
        const node: TopologyNode = {
            id: uuid(), type, label, x, y,
            status: 'stopped',
            ports: DEFAULT_PORTS[type].map(p => ({ ...p })),
            mapped: false,
        }
        this._patch({ nodes: [...this.topology.nodes, node] })
        return node
    }

    moveNode (id: string, x: number, y: number): void {
        this._patchNode(id, { x, y })
    }

    /** Resize a node during a drag. Called on every mousemove, so it relies
     *  on the canvas's gesture transaction to collapse into ONE undo step
     *  (previously it skipped history entirely, so resizes weren't undoable). */
    resizeNodeSilent (id: string, x: number, y: number, width: number, height: number): void {
        this._patch({
            nodes: this.topology.nodes.map(n => n.id === id ? { ...n, x, y, width, height } : n),
        })
    }

    renameNode (id: string, label: string): void {
        this._patchNode(id, { label })
    }

    /** Update any subset of a node's top-level fields (label, description, ram, image, notes, startupConfig) */
    updateNodeConfig (id: string, changes: Partial<TopologyNode>): void {
        this._patchNode(id, changes)
    }

    /**
     * Apply per-node changes to many nodes as ONE patch (one undo step) and,
     * when `regen` is set, regenerate configs once — instead of N patches and
     * N regenerations, which is what made bulk edits slow on big fabrics.
     * `undefined` values in `changes` delete that field.
     */
    updateNodes (updates: Array<{ id: string; changes: Partial<TopologyNode> }>, regen = true): void {
        const byId = new Map(updates.map(u => [u.id, u.changes]))
        if (!byId.size) { return }
        // Edit + config regen = ONE undo step (regen patches too).
        this.transaction(() => this._updateNodes(byId, regen))
    }

    private _updateNodes (byId: Map<string, Partial<TopologyNode>>, regen: boolean): void {
        this._patch({
            nodes: this.topology.nodes.map(n => {
                const c = byId.get(n.id)
                if (!c) { return n }
                const next: any = { ...n, ...c }
                for (const [k, v] of Object.entries(c)) { if (v === undefined) { delete next[k] } }
                return this._relabelOnVendorChange(n, next as TopologyNode)
            }),
        })
        if (regen) { this._regenerateConfigs() }
    }

    /**
     * Table view: apply a validated batch of node / port / link cell edits
     * as ONE undo step. Configs regenerate once when anything a device
     * config reads (node or port fields) changed; link-only edits
     * (bandwidth, notes, state…) skip the regen.
     */
    applyTableEdits (plan: TableEditPlan): void {
        if (!plan.changed) { return }
        this.transaction(() => {
            const applied = applyTablePlan(this.topology, plan)
            const before = new Map(this.topology.nodes.map(n => [n.id, n]))
            const nodes = applied.nodes.map(n => {
                const prev = before.get(n.id)
                // Ports edited in the same plan win over automatic renaming.
                return prev && !plan.ports.has(n.id) ? this._relabelOnVendorChange(prev, n) : n
            })
            this._patch({ ...applied, nodes })
            if (plan.nodes.size || plan.ports.size) { this._regenerateConfigs() }
        })
    }

    /**
     * Table view: delete whole rows as ONE undo step. Row ids follow the
     * table model — nodes: node id · ports: `${nodeId}/${portId}` · links:
     * link id. Deleting a device or a port also deletes the links on it.
     */
    deleteTableRows (entity: 'nodes' | 'ports' | 'links', rowIds: string[]): { rows: number; links: number } {
        const ids = new Set(rowIds)
        if (!ids.size) { return { rows: 0, links: 0 } }
        const t = this.topology
        let rows = 0
        let nodes = t.nodes
        let annotations = t.annotations
        let links = t.links
        if (entity === 'nodes') {
            nodes = t.nodes.filter(n => !ids.has(n.id))
            rows = t.nodes.length - nodes.length
            links = t.links.filter(l => !ids.has(l.sourceNodeId) && !ids.has(l.targetNodeId))
            if (annotations?.some(a => a.zoneNodeIds?.some(n => ids.has(n)))) {
                annotations = annotations.map(a => a.zoneNodeIds?.some(n => ids.has(n))
                    ? { ...a, zoneNodeIds: a.zoneNodeIds.filter(n => !ids.has(n)) } : a)
            }
        } else if (entity === 'ports') {
            nodes = t.nodes.map(n => {
                const keep = n.ports.filter(p => !ids.has(`${n.id}/${p.id}`))
                rows += n.ports.length - keep.length
                return keep.length === n.ports.length ? n : { ...n, ports: keep }
            })
            links = t.links.filter(l => !ids.has(`${l.sourceNodeId}/${l.sourcePortId}`) && !ids.has(`${l.targetNodeId}/${l.targetPortId}`))
        } else {
            links = t.links.filter(l => !ids.has(l.id))
            rows = t.links.length - links.length
        }
        const linksGone = t.links.length - links.length - (entity === 'links' ? rows : 0)
        if (!rows) { return { rows: 0, links: 0 } }
        this.transaction(() => {
            this._patch({ nodes, links, annotations })
            if (entity !== 'links') { this._regenerateConfigs() }
        })
        if (entity === 'nodes' && this._selectedNode$.value && ids.has(this._selectedNode$.value)) { this._selectedNode$.next(null) }
        return { rows, links: linksGone }
    }

    /**
     * Table view: add a device to the right of the existing ones, or an
     * interface to `nodeId` named by its vendor's scheme. One undo step.
     * Returns the new row id.
     */
    addTableRow (entity: 'nodes' | 'ports', nodeId?: string): string | null {
        const t = this.topology
        if (entity === 'nodes') {
            const maxX = t.nodes.reduce((m, n) => Math.max(m, n.x), 0)
            const minY = t.nodes.length ? Math.min(...t.nodes.map(n => n.y)) : 100
            return this.addNode('switch', t.nodes.length ? maxX + 180 : 200, minY).id
        }
        const node = nodeId ? t.nodes.find(n => n.id === nodeId) : undefined
        if (!node) { return null }
        const labels = new Set(node.ports.map(p => p.label))
        const ids = new Set(node.ports.map(p => p.id))
        let i = node.ports.length
        let gen = generatePort(node.vendor, i)
        while ((labels.has(gen.label) || ids.has(gen.id)) && i < node.ports.length + 512) { gen = generatePort(node.vendor, ++i) }
        const id = ids.has(gen.id) ? uuid() : gen.id
        this._patch({ nodes: t.nodes.map(n => n.id === node.id ? { ...n, ports: [...n.ports, { id, label: gen.label, enabled: true }] } : n) })
        return `${node.id}/${id}`
    }

    /** Dry-run: compute mapping without applying changes */
    previewMapDevices (records: DeviceInventoryRecord[]): DeviceMappingSummary {
        return this._matchDeviceRecords(records)
    }

    /** Apply device mapping from CSV records */
    mapDevices (records: DeviceInventoryRecord[]): DeviceMappingSummary {
        const result = this._matchDeviceRecords(records)

        // Build update map for matched records
        const updates = new Map<string, Partial<TopologyNode>>()
        for (const det of result.matchedDetails) {
            const rec = det.record
            const node = this.topology.nodes.find(n => n.label === det.nodeLabel)
            if (!node) { continue }
            const prior = updates.get(node.id) ?? {}
            updates.set(node.id, {
                ...prior,
                mapped: true,
                mappedBy: det.matchedBy as 'hostname' | 'mgmtIp',
                mgmtIp: keepOrIncoming(rec.mgmtIp, (prior.mgmtIp as string | undefined) ?? node.mgmtIp),
                vendor: keepOrIncoming(rec.vendor, (prior.vendor as string | undefined) ?? node.vendor),
                model: keepOrIncoming(rec.model, (prior.model as string | undefined) ?? node.model),
                serialNumber: keepOrIncoming(rec.serialNumber, (prior.serialNumber as string | undefined) ?? node.serialNumber),
                sourceId: keepOrIncoming(rec.sourceId, (prior.sourceId as string | undefined) ?? node.sourceId),
            })
        }

        const nodes = this.topology.nodes.map(node => {
            const mappedNode = updates.get(node.id)
            if (mappedNode) { return { ...node, ...mappedNode } }
            if (node.mapped || node.mappedBy) { return { ...node, mapped: false, mappedBy: undefined } }
            return node
        })

        this._patch({ nodes })
        return result
    }

    private _matchDeviceRecords (records: DeviceInventoryRecord[]): DeviceMappingSummary {
        const valid = records.filter(r =>
            !!(normText(r.hostname) || normIp(r.mgmtIp) || normText(r.serialNumber) || normText(r.sourceId)),
        )

        const byLabel = new Map<string, TopologyNode>()
        const byMgmtIp = new Map<string, TopologyNode>()

        for (const node of this.topology.nodes) {
            const labelKey = normText(node.label)
            if (labelKey && !byLabel.has(labelKey)) { byLabel.set(labelKey, node) }

            const ips = [normIp(node.mgmtIp), ...node.ports.map(p => normIp(p.ipAddress))]
                .filter(Boolean)

            for (const ip of ips) {
                if (!byMgmtIp.has(ip)) { byMgmtIp.set(ip, node) }
            }
        }

        let matched = 0
        let hostnameMatches = 0
        let mgmtIpMatches = 0
        const unmatchedRecords: DeviceInventoryRecord[] = []
        const matchedDetails: { record: DeviceInventoryRecord; nodeLabel: string; matchedBy: string }[] = []

        for (const rec of valid) {
            const hostname = normText(rec.hostname)
            const mgmtIp = normIp(rec.mgmtIp)
            let node: TopologyNode | undefined
            let matchedBy: 'hostname' | 'mgmtIp' | undefined

            if (hostname) {
                node = byLabel.get(hostname)
                if (node) { matchedBy = 'hostname' }
            }
            if (!node && mgmtIp) {
                node = byMgmtIp.get(mgmtIp)
                if (node) { matchedBy = 'mgmtIp' }
            }
            if (!node || !matchedBy) {
                unmatchedRecords.push(rec)
                continue
            }

            matched += 1
            if (matchedBy === 'hostname') { hostnameMatches += 1 }
            if (matchedBy === 'mgmtIp') { mgmtIpMatches += 1 }
            matchedDetails.push({ record: rec, nodeLabel: node.label, matchedBy })
        }

        return {
            total: valid.length,
            matched,
            unmatched: Math.max(0, valid.length - matched),
            hostnameMatches,
            mgmtIpMatches,
            unmatchedRecords,
            matchedDetails,
        }
    }

    autoAddressLinks (overwrite = false, baseCidr = '10.0.0.0/8', linkPrefix = 30): AutoAddressSummary {
        const totalLinks = this.topology.links.length
        if (!totalLinks) {
            return { totalLinks: 0, addressedLinks: 0, skippedExisting: 0, skippedMissing: 0, skippedCapacity: 0 }
        }

        // Clamp prefix to valid range for link subnets (24-31)
        const prefix = Math.max(24, Math.min(31, linkPrefix))
        const subnetSize = Math.pow(2, 32 - prefix)  // IPs per subnet (e.g., /30=4, /31=2, /24=256)
        const isP2P = prefix === 31  // RFC 3021: /31 uses .0 and .1 directly

        const { networkStart, networkEnd } = parseBaseCidr(baseCidr)

        const nodes = this.topology.nodes.map(n => ({
            ...n,
            ports: n.ports.map(p => ({ ...p })),
        }))
        const nodeById = new Map(nodes.map(n => [n.id, n] as const))

        let addressedLinks = 0
        let skippedExisting = 0
        let skippedMissing = 0
        let skippedCapacity = 0

        for (const link of this.topology.links) {
            const sourceNode = nodeById.get(link.sourceNodeId)
            const targetNode = nodeById.get(link.targetNodeId)
            const sourcePort = sourceNode?.ports.find(p => p.id === link.sourcePortId)
            const targetPort = targetNode?.ports.find(p => p.id === link.targetPortId)

            if (!sourcePort || !targetPort) {
                skippedMissing += 1
                continue
            }

            // Skip L2 ports (access/trunk from service profile) — they shouldn't get L3 IPs
            if (sourcePort.vlanMode === 'access' || sourcePort.vlanMode === 'trunk'
                || targetPort.vlanMode === 'access' || targetPort.vlanMode === 'trunk') {
                skippedExisting += 1
                continue
            }

            if (!overwrite && (sourcePort.ipAddress?.trim() || targetPort.ipAddress?.trim())) {
                skippedExisting += 1
                continue
            }

            const subnetNetwork = networkStart + addressedLinks * subnetSize
            if (subnetNetwork + subnetSize - 1 > networkEnd) {
                skippedCapacity += 1
                continue
            }

            if (isP2P) {
                // /31 (RFC 3021): both addresses are usable, no network/broadcast
                sourcePort.ipAddress = `${intToIp(subnetNetwork)}/31`
                targetPort.ipAddress = `${intToIp(subnetNetwork + 1)}/31`
            } else {
                // /30, /29, /28, etc.: skip network address (.0), assign .1 and .2
                sourcePort.ipAddress = `${intToIp(subnetNetwork + 1)}/${prefix}`
                targetPort.ipAddress = `${intToIp(subnetNetwork + 2)}/${prefix}`
            }
            addressedLinks += 1
        }

        this._patch({ nodes })

        // Regenerate vendor configs so interfaces get their IP addresses
        if (addressedLinks > 0) {
            this._regenerateConfigs()
        }

        return {
            totalLinks,
            addressedLinks,
            skippedExisting,
            skippedMissing,
            skippedCapacity,
        }
    }

    autoAssignLoopbacks (overwrite = false, baseCidr = '172.16.0.0/16'): AutoLoopbackSummary {
        const totalNodes = this.topology.nodes.length
        if (!totalNodes) {
            return {
                totalNodes: 0,
                eligibleNodes: 0,
                assigned: 0,
                skippedExisting: 0,
                skippedIneligible: 0,
                skippedCapacity: 0,
            }
        }

        const { networkStart, networkEnd } = parseHostCidr(baseCidr)
        const eligibleTypes: NodeType[] = ['router', 'switch', 'firewall']

        const nodes = this.topology.nodes.map(n => ({
            ...n,
            ports: n.ports.map(p => ({ ...p })),
        }))

        const reserved = new Set<string>()
        for (const node of nodes) {
            // Reserve existing loopback + mgmt IPs so we don't assign duplicates
            const loopIp = normIp(node.loopbackIp)
            if (loopIp) { reserved.add(loopIp) }
            const mgmtIp = normIp(node.mgmtIp)
            if (mgmtIp) { reserved.add(mgmtIp) }
            for (const port of node.ports) {
                const ip = normIp(port.ipAddress)
                if (ip) { reserved.add(ip) }
            }
        }

        let eligibleNodes = 0
        let assigned = 0
        let skippedExisting = 0
        let skippedIneligible = 0
        let skippedCapacity = 0
        let cursor = networkStart + 1   // skip network address (.0)

        for (const node of nodes) {
            if (!eligibleTypes.includes(node.type)) {
                skippedIneligible += 1
                continue
            }
            eligibleNodes += 1

            const currentIp = normIp(node.loopbackIp)
            if (currentIp && !overwrite) {
                skippedExisting += 1
                continue
            }

            while (cursor <= networkEnd && reserved.has(intToIp(cursor))) {
                cursor += 1
            }
            if (cursor > networkEnd) {
                skippedCapacity += 1
                continue
            }

            const ip = intToIp(cursor)
            cursor += 1
            node.loopbackIp = `${ip}/32`
            reserved.add(ip)
            assigned += 1
        }

        this._patch({ nodes })

        // Regenerate vendor configs so Loopback0 interface and router-id reflect the new IPs
        if (assigned > 0) {
            this._regenerateConfigs()
        }

        return {
            totalNodes,
            eligibleNodes,
            assigned,
            skippedExisting,
            skippedIneligible,
            skippedCapacity,
        }
    }

    /** Update a single port's fields (ipAddress, description, enabled) */
    updatePort (nodeId: string, portId: string, changes: Partial<NodePort>): void {
        const node = this.topology.nodes.find(n => n.id === nodeId)
        if (!node) { return }
        const ports = node.ports.map(p => p.id === portId ? { ...p, ...changes } : p)
        this._patchNode(nodeId, { ports })
        // Every port field that goes through this method (label, ipAddress,
        // ipv6Address, description, speed, vlanMode, vlan, trunk*, enabled)
        // is read by the emitter at regen time. Without re-running the
        // emit, node.startupConfig drifts from the in-memory topology and
        // the user sees stale config in the side panel / config viewer
        // after each edit — most obvious on rename, where the new
        // interface name doesn't show up in `set interfaces ...` lines
        // until something else triggers a regen. Re-emit immediately so
        // edits propagate visually.
        this._regenerateConfigs()
    }

    // ── Node status ────────────────────────────────────────────────────────

    setNodeStatus (id: string, status: NodeStatus): void {
        this._patchNode(id, { status })
    }

    startNode (id: string): void  { this._patchNode(id, { status: 'running' }) }
    stopNode (id: string): void   { this._patchNode(id, { status: 'stopped' }) }
    suspendNode (id: string): void {
        const node = this.topology.nodes.find(n => n.id === id)
        // only running nodes can be suspended
        if (node?.status === 'running') { this._patchNode(id, { status: 'suspended' }) }
    }

    startAll (): void {
        this._patch({
            nodes: this.topology.nodes.map(n => ({ ...n, status: 'running' as NodeStatus })),
        })
    }

    stopAll (): void {
        this._patch({
            nodes: this.topology.nodes.map(n => ({ ...n, status: 'stopped' as NodeStatus })),
        })
    }

    get runningCount (): number { return this.topology.nodes.filter(n => n.status === 'running').length }
    get stoppedCount (): number { return this.topology.nodes.filter(n => n.status === 'stopped').length }

    removeNode (id: string): void {
        this._patch({
            nodes: this.topology.nodes.filter(n => n.id !== id),
            links: this.topology.links.filter(
                l => l.sourceNodeId !== id && l.targetNodeId !== id),
            annotations: this._annotationsWithout(id),
        })
        if (this._selectedNode$.value === id) { this._selectedNode$.next(null) }
    }

    /** Annotations with `nodeId` dropped from every zone's member list. */
    private _annotationsWithout (nodeId: string): Annotation[] | undefined {
        const anns = this.topology.annotations
        if (!anns?.some(a => a.zoneNodeIds?.includes(nodeId))) { return anns }
        return anns.map(a => a.zoneNodeIds?.includes(nodeId)
            ? { ...a, zoneNodeIds: a.zoneNodeIds.filter(n => n !== nodeId) }
            : a)
    }

    // ── Zone membership ────────────────────────────────────────────────────

    /**
     * Recompute zone membership by geometry: a node belongs to every zone
     * whose rectangle contains the node's centre. Scope it with `nodeIds`
     * (after nodes move / are added) or `zoneIds` (after a zone is resized);
     * pairs outside the scope keep their current membership. No-op (and no
     * undo entry) when nothing changes.
     */
    syncZoneMembership (scope: { nodeIds?: string[]; zoneIds?: string[] }): void {
        const anns = this.topology.annotations ?? []
        const nodeScope = scope.nodeIds ? new Set(scope.nodeIds) : null
        const zoneScope = scope.zoneIds ? new Set(scope.zoneIds) : null
        let changed = false
        const next = anns.map(a => {
            if (!a.isZone) { return a }
            const wholeZone = zoneScope?.has(a.id) ?? false
            if (!wholeZone && !nodeScope) { return a }
            const members = new Set(a.zoneNodeIds ?? [])
            for (const n of this.topology.nodes) {
                if (!wholeZone && !nodeScope!.has(n.id)) { continue }
                const cx = n.x + (n.width ?? NODE_W) / 2
                const cy = n.y + (n.height ?? NODE_H) / 2
                const inside = cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height
                if (inside) { members.add(n.id) } else { members.delete(n.id) }
            }
            const before = a.zoneNodeIds ?? []
            if (before.length === members.size && before.every(id => members.has(id))) { return a }
            changed = true
            return { ...a, zoneNodeIds: [...members] }
        })
        if (changed) { this._patch({ annotations: next }) }
    }

    // ── Stacking order ─────────────────────────────────────────────────────
    // Within each layer (nodes, shapes) SVG paints in array order, so the
    // last element is on top. Links < nodes < shapes is fixed by the layer
    // groups in the template.

    reorderNodes (ids: string[], where: 'front' | 'back' | 'forward' | 'backward'): void {
        const set = new Set(ids)
        if (where === 'forward' || where === 'backward') {
            const next = stepOrder(this.topology.nodes, set, where)
            if (next.some((n, i) => n !== this.topology.nodes[i])) { this._patch({ nodes: next }) }
            return
        }
        const moved = this.topology.nodes.filter(n => set.has(n.id))
        if (!moved.length) { return }
        const rest = this.topology.nodes.filter(n => !set.has(n.id))
        this._patch({ nodes: where === 'front' ? [...rest, ...moved] : [...moved, ...rest] })
    }

    reorderAnnotations (ids: string[], where: 'front' | 'back' | 'forward' | 'backward'): void {
        const anns = this.topology.annotations ?? []
        const set = new Set(ids)
        if (where === 'forward' || where === 'backward') {
            const next = stepOrder(anns, set, where)
            if (next.some((a, i) => a !== anns[i])) { this._patch({ annotations: next }) }
            return
        }
        const moved = anns.filter(a => set.has(a.id))
        if (!moved.length) { return }
        const rest = anns.filter(a => !set.has(a.id))
        this._patch({ annotations: where === 'front' ? [...rest, ...moved] : [...moved, ...rest] })
    }

    // ── Groups (Ctrl+G) ────────────────────────────────────────────────────

    /** Put the given devices and shapes in one new group (replacing any
     *  groups they were in). Returns the group id. */
    groupItems (nodeIds: string[], shapeIds: string[]): string | null {
        if (nodeIds.length + shapeIds.length < 2) { return null }
        const gid = uuid()
        const ns = new Set(nodeIds)
        const ss = new Set(shapeIds)
        this._patch({
            nodes: this.topology.nodes.map(n => ns.has(n.id) ? { ...n, groupId: gid } : n),
            annotations: (this.topology.annotations ?? []).map(a => ss.has(a.id) ? { ...a, groupId: gid } : a),
        })
        return gid
    }

    /** Take the given items out of their groups. */
    ungroupItems (nodeIds: string[], shapeIds: string[]): number {
        const ns = new Set(nodeIds)
        const ss = new Set(shapeIds)
        let n = 0
        const strip = <T extends { id: string; groupId?: string }>(x: T, set: Set<string>): T => {
            if (!set.has(x.id) || !x.groupId) { return x }
            n++
            const { groupId: _g, ...rest } = x
            return rest as T
        }
        const nodes = this.topology.nodes.map(x => strip(x, ns))
        const annotations = (this.topology.annotations ?? []).map(x => strip(x, ss))
        if (n) { this._patch({ nodes, annotations }) }
        return n
    }

    /**
     * Copies (paste / duplicate / clone) must not join the originals' groups.
     * Members copied together form a NEW group each; a lone copy is ungrouped.
     */
    regroupCopies (nodeIds: string[], shapeIds: string[]): void {
        const ns = new Set(nodeIds)
        const ss = new Set(shapeIds)
        const count = new Map<string, number>()
        for (const n of this.topology.nodes) { if (ns.has(n.id) && n.groupId) { count.set(n.groupId, (count.get(n.groupId) ?? 0) + 1) } }
        for (const a of this.topology.annotations ?? []) { if (ss.has(a.id) && a.groupId) { count.set(a.groupId, (count.get(a.groupId) ?? 0) + 1) } }
        if (!count.size) { return }
        const fresh = new Map([...count].filter(([, c]) => c > 1).map(([g]) => [g, uuid()]))
        const remap = <T extends { id: string; groupId?: string }>(x: T, set: Set<string>): T => {
            if (!set.has(x.id) || !x.groupId) { return x }
            const g = fresh.get(x.groupId)
            if (g) { return { ...x, groupId: g } }
            const { groupId: _g, ...rest } = x
            return rest as T
        }
        this._patch({
            nodes: this.topology.nodes.map(x => remap(x, ns)),
            annotations: (this.topology.annotations ?? []).map(x => remap(x, ss)),
        })
    }

    // ── Link drawing style ─────────────────────────────────────────────────

    /** Topology-wide default for links without a per-link `routing`. */
    setLinkStyle (style: 'curved' | 'straight'): void {
        this._patch({ linkStyle: style })
    }

    selectNode (id: string | null): void {
        this._selectedNode$.next(id)
        this._selectedLink$.next(null)
    }

    getNode (id: string): TopologyNode | undefined {
        return this.topology.nodes.find(n => n.id === id)
    }

    /** Duplicate a node with an x/y offset; returns the new node's id */
    duplicateNode (source: TopologyNode, dx: number, dy: number): string {
        const node = this._cloneNode(source, dx, dy)
        this._patch({ nodes: [...this.topology.nodes, node] })
        return node.id
    }

    /**
     * Paste a set of nodes plus the links that run BETWEEN them, as one undo
     * step. Links to nodes outside the set are dropped (their far end isn't
     * being copied). Returns the new node ids in input order.
     */
    pasteNodes (sources: TopologyNode[], links: TopologyLink[], dx: number, dy: number): string[] {
        const idMap = new Map<string, string>()
        const clones = sources.map(s => {
            const c = this._cloneNode(s, dx, dy)
            idMap.set(s.id, c.id)
            return c
        })
        const clonedLinks: TopologyLink[] = links
            .filter(l => idMap.has(l.sourceNodeId) && idMap.has(l.targetNodeId)
                && !l.sourceAnnotationId && !l.targetAnnotationId)
            .map(l => ({
                ...l,
                id: uuid(),
                sourceNodeId: idMap.get(l.sourceNodeId)!,
                targetNodeId: idMap.get(l.targetNodeId)!,
                status: undefined,
                waypoints: l.waypoints?.map(w => ({ x: w.x + dx, y: w.y + dy })),
                labels: l.labels?.map(lb => ({ ...lb, id: uuid() })),
            }))
        this._patch({
            nodes: [...this.topology.nodes, ...clones],
            links: [...this.topology.links, ...clonedLinks],
        })
        return clones.map(c => c.id)
    }

    /** Copy a node's drawing + config shape, but NOT its per-device identity
     *  (mgmt IP, loopbacks, serial, SR SIDs, host NIC mapping). Keeping those
     *  produced a clone that collided with the original on every address. */
    private _cloneNode (source: TopologyNode, dx: number, dy: number): TopologyNode {
        return {
            ...source,
            id: uuid(),
            x: source.x + dx,
            y: source.y + dy,
            label: source.label + '-copy',
            status: 'stopped',
            ports: source.ports.map(p => ({ ...p, ipAddress: undefined, ipv6Address: undefined })),
            mapped: false,
            mappedBy: undefined,
            mgmtIp: undefined,
            loopbackIp: undefined,
            loopbackIpv6: undefined,
            loopbackIpSecondary: undefined,
            serialNumber: undefined,
            sourceId: undefined,
            nodeSid: undefined,
            srv6Locator: undefined,
            hostInterface: undefined,
        }
    }

    // ── Link CRUD ──────────────────────────────────────────────────────────

    addLink (
        sourceNodeId: string, sourcePortId: string,
        targetNodeId: string, targetPortId: string,
    ): TopologyLink | null {
        if (sourceNodeId === targetNodeId) { return null }
        const usedPorts = new Set(
            this.topology.links.flatMap(l => [
                `${l.sourceNodeId}:${l.sourcePortId}`,
                `${l.targetNodeId}:${l.targetPortId}`,
            ]),
        )
        if (
            usedPorts.has(`${sourceNodeId}:${sourcePortId}`) ||
            usedPorts.has(`${targetNodeId}:${targetPortId}`)
        ) { return null }

        const link: TopologyLink = {
            id: uuid(), type: 'ethernet',
            sourceNodeId, sourcePortId, targetNodeId, targetPortId,
        }
        this._patch({ links: [...this.topology.links, link] })
        return link
    }

    /**
     * Add a link where one or both endpoints may be a shape (annotation) instead of a node.
     * For node endpoints, provide nodeId + portId. For shape endpoints, provide annotationId.
     */
    addShapeLink (opts: {
        sourceNodeId?: string; sourcePortId?: string; sourceAnnotationId?: string
        sourceAnchorX?: number; sourceAnchorY?: number
        targetNodeId?: string; targetPortId?: string; targetAnnotationId?: string
        targetAnchorX?: number; targetAnchorY?: number
    }): TopologyLink | null {
        const link: TopologyLink = {
            id: uuid(), type: 'ethernet',
            sourceNodeId: opts.sourceNodeId ?? '',
            sourcePortId: opts.sourcePortId ?? '',
            targetNodeId: opts.targetNodeId ?? '',
            targetPortId: opts.targetPortId ?? '',
            sourceAnnotationId: opts.sourceAnnotationId,
            targetAnnotationId: opts.targetAnnotationId,
            sourceAnchorX: opts.sourceAnchorX,
            sourceAnchorY: opts.sourceAnchorY,
            targetAnchorX: opts.targetAnchorX,
            targetAnchorY: opts.targetAnchorY,
        }
        this._patch({ links: [...this.topology.links, link] })
        return link
    }

    /** Update any subset of a link's config fields */
    updateLinkConfig (id: string, changes: Partial<TopologyLink>): void {
        this._patch({
            links: this.topology.links.map(l => l.id === id ? { ...l, ...changes } : l),
        })
    }

    removeLink (id: string): void {
        this._patch({ links: this.topology.links.filter(l => l.id !== id) })
        if (this._selectedLink$.value === id) { this._selectedLink$.next(null) }
    }

    addPort (nodeId: string, label: string): void {
        const node = this.getNode(nodeId)
        if (!node) { return }
        const id = uuid()
        const newPort: NodePort = { id, label, enabled: true }
        this._patch({
            nodes: this.topology.nodes.map(n =>
                n.id === nodeId ? { ...n, ports: [...n.ports, newPort] } : n,
            ),
        })
    }

    removePort (nodeId: string, portId: string): void {
        // Remove the port and any links that reference it
        const links = this.topology.links.filter(
            l => !(l.sourceNodeId === nodeId && l.sourcePortId === portId) &&
                 !(l.targetNodeId === nodeId && l.targetPortId === portId),
        )
        this._patch({
            nodes: this.topology.nodes.map(n =>
                n.id === nodeId ? { ...n, ports: n.ports.filter(p => p.id !== portId) } : n,
            ),
            links,
        })
    }

    patchLink (id: string, changes: Partial<TopologyLink>): void {
        this._patchSilent({
            links: this.topology.links.map(l => l.id === id ? { ...l, ...changes } : l),
        })
    }

    toggleLinkDown (id: string): void {
        this.toggleLinksDown([id])
    }

    toggleLinksDown (ids: string[]): void {
        const idSet = new Set(ids)
        // If ANY of the selected links is currently up, mark all down. Otherwise restore all.
        const anyUp = this.topology.links.some(l => idSet.has(l.id) && l.status !== 'down')
        const target: 'up' | 'down' = anyUp ? 'down' : 'up'
        this._patch({
            links: this.topology.links.map(l =>
                idSet.has(l.id) ? { ...l, status: target } : l,
            ),
        })
    }

    batchMoveNodes (updates: { id: string; x: number; y: number }[]): void {
        const map = new Map(updates.map(u => [u.id, u]))
        this._patch({
            nodes: this.topology.nodes.map(n => {
                const u = map.get(n.id)
                return u ? { ...n, x: u.x, y: u.y } : n
            }),
        })
    }

    clearTopology (): void {
        this._patch({ nodes: [], links: [], annotations: [] })
    }

    addAnnotation (x: number, y: number): Annotation {
        const ann: Annotation = { id: uuid(), x, y, text: 'Note', width: 180, height: 60 }
        this._patch({ annotations: [...(this.topology.annotations ?? []), ann] })
        return ann
    }

    addRectangle (x: number, y: number, w = 120, h = 80): Annotation {
        return this.addShape('rectangle', x, y, w, h)
    }

    addShape (type: AnnotationType, x: number, y: number, w = 120, h = 80): Annotation {
        if (type === 'line' || type === 'line-h') {
            // Lines run along the longer side of the requested box.
            const p = legacyLineToPoints(x, y, w, h)
            return this.addLine(p.x1, p.y1, p.x2, p.y2)
        }
        const shape: Annotation = {
            id: uuid(), type, x, y, text: '', width: w, height: h,
            fillColor: '#0f2744',
            strokeColor: '#3b82f6',
            strokeWidth: 1.5,
            opacity: 0.85,
            cornerRadius: type === 'rectangle' ? 10 : 0,
            label: '',
        }
        this._patch({ annotations: [...(this.topology.annotations ?? []), shape] })
        return shape
    }

    /** Add a two-endpoint line (arrowEnd for an arrow). */
    addLine (x1: number, y1: number, x2: number, y2: number, opts: Partial<Annotation> = {}): Annotation {
        const shape: Annotation = {
            id: uuid(), type: 'line', text: '', label: '',
            ...lineFromPoints(x1, y1, x2, y2),
            strokeColor: '#3b82f6',
            strokeWidth: 2,
            opacity: 1,
            ...opts,
        }
        this._patch({ annotations: [...(this.topology.annotations ?? []), shape] })
        return shape
    }

    addImageAnnotation (x: number, y: number, imageData: string, w: number, h: number): Annotation {
        const shape: Annotation = {
            id: uuid(), type: 'image', x, y, text: '', width: w, height: h,
            imageData,
            strokeColor: 'transparent',
            strokeWidth: 0,
            opacity: 1,
        }
        this._patch({ annotations: [...(this.topology.annotations ?? []), shape] })
        return shape
    }

    duplicateAnnotation (ann: Annotation, dx = 30, dy = 30): string {
        const clone: Annotation = { ...ann, id: uuid(), x: ann.x + dx, y: ann.y + dy, locked: undefined }
        // A copied zone must not claim the original zone's devices — it
        // captures whatever its new bounds contain.
        if (clone.isZone) { clone.zoneNodeIds = [] }
        this._patch({ annotations: [...(this.topology.annotations ?? []), clone] })
        if (clone.isZone) { this.syncZoneMembership({ zoneIds: [clone.id] }) }
        return clone.id
    }

    updateAnnotation (id: string, changes: Partial<Annotation>): void {
        this._patch({
            annotations: (this.topology.annotations ?? []).map(a =>
                a.id === id ? { ...a, ...changes } : a,
            ),
        })
    }

    /** Move devices and shapes together in ONE patch (group drag frame). */
    batchMove (
        nodes: { id: string; x: number; y: number }[],
        shapes: { id: string; x: number; y: number }[] = [],
    ): void {
        if (!nodes.length && !shapes.length) { return }
        const nm = new Map(nodes.map(u => [u.id, u]))
        const sm = new Map(shapes.map(u => [u.id, u]))
        const partial: Partial<Topology> = {}
        if (nm.size) {
            partial.nodes = this.topology.nodes.map(n => {
                const u = nm.get(n.id)
                return u ? { ...n, x: u.x, y: u.y } : n
            })
        }
        if (sm.size) {
            partial.annotations = (this.topology.annotations ?? []).map(a => {
                const u = sm.get(a.id)
                return u ? { ...a, x: u.x, y: u.y } : a
            })
        }
        this._patch(partial)
    }

    removeAnnotation (id: string): void {
        this._patch({ annotations: (this.topology.annotations ?? []).filter(a => a.id !== id) })
    }

    selectLink (id: string | null): void {
        this._selectedLink$.next(id)
        this._selectedNode$.next(null)
    }

    getLink (id: string): TopologyLink | undefined {
        return this.topology.links.find(l => l.id === id)
    }

    /** Returns the two nodes for a link */
    linkNodes (link: TopologyLink): { source: TopologyNode | undefined; target: TopologyNode | undefined } {
        return {
            source: this.topology.nodes.find(n => n.id === link.sourceNodeId),
            target: this.topology.nodes.find(n => n.id === link.targetNodeId),
        }
    }

    // ── Topology-level ─────────────────────────────────────────────────────

    newTopology (name = 'Untitled Topology'): void {
        this._history = []; this._future = []
        this._topology$.next(this._empty(name))
        this._selectedNode$.next(null)
        this._selectedLink$.next(null)
    }

    loadTemplate (tpl: TopologyTemplate): void {
        const now = new Date().toISOString()
        const idMap: string[] = []
        let hasVendor = false

        const nodes: TopologyNode[] = tpl.nodes.map(def => {
            const id = uuid()
            idMap.push(id)

            // Use custom ports when provided, otherwise fall back to DEFAULT_PORTS
            const ports: NodePort[] = def.ports && def.ports.length > 0
                ? def.ports.map(p => ({ ...p }))
                : DEFAULT_PORTS[def.type].map(p => ({ ...p }))

            if (def.vendor) { hasVendor = true }

            const node: TopologyNode = {
                id,
                type: def.type,
                label: def.label,
                x: def.x,
                y: def.y,
                status: 'stopped',
                ports,
                mapped: false,
                vendor: def.vendor,
                model: def.model,
                switchFamily: def.switchFamily,
                mgmtIp: def.mgmtIp,
                loopbackIp: def.loopbackIp,
                loopbackIpv6: def.loopbackIpv6,
                loopbackIpSecondary: def.loopbackIpSecondary,
                vlans: def.vlans ? def.vlans.map(v => ({ ...v })) : undefined,
                asn: def.asn,
                overlayAsn: def.overlayAsn,
                role: def.role,
                ospfArea: def.ospfArea,
                isisLevel: def.isisLevel,
                nodeSid: def.nodeSid,
                srgbStart: def.srgbStart,
                srgbEnd: def.srgbEnd,
                srv6Locator: def.srv6Locator,
                mplsLdp: def.mplsLdp,
                // R2: propagate per-node template fields added in Round 2.
                description: def.description,
                image: def.image,
                // Per-node staging; deep-copied so user edits don't mutate the template.
                ...(def.staging ? { staging: JSON.parse(JSON.stringify(def.staging)) } : {}),
            } as TopologyNode

            return node
        })

        const links: TopologyLink[] = tpl.links
            .flatMap(def => {
                const sourceNodeId = idMap[def.sourceNode]
                const targetNodeId = idMap[def.targetNode]
                if (!sourceNodeId || !targetNodeId) { return [] }
                const link: TopologyLink = {
                    id: uuid(),
                    type: 'ethernet',
                    sourceNodeId,
                    sourcePortId: def.sourcePort,
                    targetNodeId,
                    targetPortId: def.targetPort,
                }
                return [link]
            })

        this._history = []; this._future = []
        this._topology$.next({
            id: uuid(),
            name: tpl.name,
            nodes,
            links,
            createdAt: now,
            updatedAt: now,
            // Propagate routing hints from template
            underlayProtocol: tpl.underlayProtocol,
            overlayProtocol: (tpl as any).overlayProtocol,
            ibgpScope: tpl.ibgpScope,
            overlayEnabled: tpl.overlayEnabled,
            vniBase: tpl.vniBase,
            serviceProfileId: (tpl as any).serviceProfileId,
            irbEnabled: tpl.irbEnabled,
            irbGatewayBase: tpl.irbGatewayBase,
            irbMode: tpl.irbMode,
            oismEnabled: tpl.oismEnabled,
            macVrfEnabled: tpl.macVrfEnabled,
            macVrfServiceType: tpl.macVrfServiceType,
            telemetryEnabled: tpl.telemetryEnabled,
            // R2: fabric-wide staging defaults + annotations from template.
            // Deep-copied so user edits don't mutate the template object.
            ...(tpl.staging ? { staging: JSON.parse(JSON.stringify(tpl.staging)) } : {}),
            ...(tpl.annotations?.length ? { annotations: tpl.annotations.map(a => ({ ...a })) } : {}),
            // RLI 52387: carry IP-VRF / EVPN T5 stitching definitions into the
            // live topology. Deep-cloned (nested objects/arrays) so canvas
            // edits never mutate the source template.
            ...(tpl.vrfs?.length ? { vrfs: JSON.parse(JSON.stringify(tpl.vrfs)) } : {}),
            ...(tpl.policies?.length ? { policies: JSON.parse(JSON.stringify(tpl.policies)) } : {}),
            ...(tpl.esiLags?.length ? { esiLags: JSON.parse(JSON.stringify(tpl.esiLags)) } : {}),
        })
        this._selectedNode$.next(null)
        this._selectedLink$.next(null)

        // Generate configs after topology is committed (topology-aware: BGP neighbors from links)
        if (hasVendor) {
            this._regenerateConfigs()
        }
    }

    rename (name: string): void { this._patch({ name }) }

    /** Always stamps linkStyle so a saved file is distinguishable from a
     *  pre-linkStyle file (see the routing migration in importJSON). */
    exportJSON (): string {
        const out = JSON.parse(JSON.stringify({ ...this.topology, linkStyle: this.topology.linkStyle ?? 'curved' }))
        // Secrets are written encrypted (machine-bound) — see topology-secrets.ts.
        encryptTopologySecrets(out, getSecretsBridge())
        return JSON.stringify(out, null, 2)
    }

    /** Encrypted secrets in the last imported file that couldn't be opened
     *  on this machine (file came from another machine/user). The canvas
     *  surfaces this so the user knows to attach a credential profile. */
    lastImportLostSecrets = 0

    importJSON (json: string): boolean {
        try {
            const t = JSON.parse(json) as Topology
            if (!Array.isArray(t.nodes) || !Array.isArray(t.links)) { return false }
            this._abortTransaction()
            this._history = []; this._future = []
            this.lastImportLostSecrets = decryptTopologySecrets(t, getSecretsBridge())
            // migrate old topologies: ensure ports have enabled field
            // Reset node statuses to 'stopped' — saved status is stale; containers may not be running
            t.nodes = t.nodes.map(n => ({
                ...n,
                status: 'stopped' as NodeStatus,
                ports: n.ports.map(p => ({ ...p, enabled: p.enabled ?? true })),
            }))
            // Before per-link curved/straight existed, routing 'straight' was
            // what toggling Orthogonal OFF wrote — it meant "use the canvas
            // default", not "force straight". Drop it so those links keep
            // following the topology-wide style.
            t.links = t.links.map(l => (l.routing as string) === 'straight' && !t.linkStyle
                ? { ...l, routing: undefined }
                : l)
            // Legacy 'line-h' (a thin rotated bar) → real two-endpoint line.
            if (t.annotations?.some(a => a.type === 'line-h')) {
                t.annotations = t.annotations.map(a => a.type === 'line-h' ? migrateLegacyLine(a) : a)
            }
            this._topology$.next(t)
            this._selectedNode$.next(null)
            this._selectedLink$.next(null)
            // Re-emit every node's startupConfig against the CURRENT emitter.
            // The saved JSON carries config strings frozen at save-time; if the
            // emitter has changed since (new rules, removed legacy stanzas,
            // bug fixes), loading the file would show stale config until
            // something else triggered a regen. Force a regen here so the
            // viewer always reflects the live emitter.
            this._regenerateConfigs(true)
            return true
        } catch { return false }
    }

    freePorts (nodeId: string): NodePort[] {
        const node = this.topology.nodes.find(n => n.id === nodeId)
        if (!node) { return [] }
        const used = new Set(
            this.topology.links.flatMap(l => {
                const r: string[] = []
                if (l.sourceNodeId === nodeId) { r.push(l.sourcePortId) }
                if (l.targetNodeId === nodeId) { r.push(l.targetPortId) }
                return r
            }),
        )
        return node.ports.filter(p => !used.has(p.id) && p.enabled)
    }

    // ── IPv6 auto-addressing ────────────────────────────────────────────────

    autoAddressLinksV6 (overwrite = false, basePrefix = '2001:db8::/32'): AutoAddressSummary {
        const totalLinks = this.topology.links.length
        if (!totalLinks) {
            return { totalLinks: 0, addressedLinks: 0, skippedExisting: 0, skippedMissing: 0, skippedCapacity: 0 }
        }

        const nodes = this.topology.nodes.map(n => ({
            ...n,
            ports: n.ports.map(p => ({ ...p })),
        }))
        const nodeById = new Map(nodes.map(n => [n.id, n] as const))

        let addressedLinks = 0
        let skippedExisting = 0
        let skippedMissing = 0

        // Parse base prefix for generation
        const [baseIp] = basePrefix.split('/')
        const baseParts = expandIPv6(baseIp)

        for (const link of this.topology.links) {
            const sourceNode = nodeById.get(link.sourceNodeId)
            const targetNode = nodeById.get(link.targetNodeId)
            const sourcePort = sourceNode?.ports.find(p => p.id === link.sourcePortId)
            const targetPort = targetNode?.ports.find(p => p.id === link.targetPortId)

            if (!sourcePort || !targetPort) { skippedMissing += 1; continue }
            if (!overwrite && (sourcePort.ipv6Address?.trim() || targetPort.ipv6Address?.trim())) {
                skippedExisting += 1; continue
            }

            // Each link gets a /127 subnet: base::linkIndex*2 and base::linkIndex*2+1
            const subnetIdx = addressedLinks
            const addr0 = formatIPv6WithOffset(baseParts, subnetIdx * 2)
            const addr1 = formatIPv6WithOffset(baseParts, subnetIdx * 2 + 1)

            sourcePort.ipv6Address = `${addr0}/127`
            targetPort.ipv6Address = `${addr1}/127`
            addressedLinks += 1
        }

        this._patch({ nodes })

        // Regenerate vendor configs so interfaces get their IPv6 addresses
        if (addressedLinks > 0) {
            this._regenerateConfigs()
        }

        return { totalLinks, addressedLinks, skippedExisting, skippedMissing, skippedCapacity: 0 }
    }

    autoAssignLoopbacksV6 (overwrite = false, basePrefix = 'fd00::/64'): AutoLoopbackSummary {
        const totalNodes = this.topology.nodes.length
        if (!totalNodes) {
            return { totalNodes: 0, eligibleNodes: 0, assigned: 0, skippedExisting: 0, skippedIneligible: 0, skippedCapacity: 0 }
        }

        const [baseIp] = basePrefix.split('/')
        const baseParts = expandIPv6(baseIp)
        const eligibleTypes: NodeType[] = ['router', 'switch', 'firewall']

        const nodes = this.topology.nodes.map(n => ({ ...n, ports: n.ports.map(p => ({ ...p })) }))

        let eligibleNodes = 0
        let assigned = 0
        let skippedExisting = 0
        let skippedIneligible = 0
        let cursor = 1

        for (const node of nodes) {
            if (!eligibleTypes.includes(node.type)) { skippedIneligible += 1; continue }
            eligibleNodes += 1

            if (node.loopbackIpv6?.trim() && !overwrite) { skippedExisting += 1; continue }

            node.loopbackIpv6 = `${formatIPv6WithOffset(baseParts, cursor)}/128`
            cursor += 1
            assigned += 1
        }

        this._patch({ nodes })

        // Regenerate vendor configs so Loopback0 interface and router-id reflect the new IPs
        if (assigned > 0) {
            this._regenerateConfigs()
        }

        return { totalNodes, eligibleNodes, assigned, skippedExisting, skippedIneligible, skippedCapacity: 0 }
    }

    // ── Topology Builder ─────────────────────────────────────────────────────

    /** Pure layout computation — returns positioned nodes & links without committing */
    computeTopologyPreview (config: BuilderConfig): PreviewTopology {
        const TIER_SPACING_Y = 200
        const NODE_SPACING_X = 140
        const roleTier: Record<string, number> = {
            'super-spine': 0, spine: 1, leaf: 2, 'border-leaf': 2,
            tor: 3, access: 3, aggregation: 1, core: 0, gateway: 0, custom: 3,
        }

        const sortedGroups = [...config.groups].sort(
            (a, b) => (roleTier[a.role] ?? 2) - (roleTier[b.role] ?? 2),
        )

        const nodes: PreviewNode[] = []
        const nodeIndicesByRole = new Map<NodeRole, number[]>()

        let globalTierIdx = -1
        let prevTier = -1
        for (const group of sortedGroups) {
            const tier = roleTier[group.role] ?? 2
            if (tier !== prevTier) { globalTierIdx += 1; prevTier = tier }

            const roleMeta = NODE_ROLE_META[group.role]
            const y = 80 + globalTierIdx * TIER_SPACING_Y
            const totalWidth = group.count * NODE_SPACING_X
            const startX = Math.max(80, 400 - totalWidth / 2)

            const roleIndices: number[] = nodeIndicesByRole.get(group.role) ?? []

            for (let i = 0; i < group.count; i++) {
                const idx = nodes.length
                nodes.push({
                    role: group.role,
                    label: `${roleMeta.label}-${i + 1}`,
                    x: startX + i * NODE_SPACING_X,
                    y,
                    portCount: group.portCount ?? roleMeta.defaultPortCount,
                })
                roleIndices.push(idx)
            }
            nodeIndicesByRole.set(group.role, roleIndices)
        }

        // Link pairing
        const links: PreviewLink[] = []
        const portCapacity = new Map<number, number>() // nodeIdx → max ports
        for (let ni = 0; ni < nodes.length; ni++) {
            const grp = config.groups.find(g => g.role === nodes[ni].role)
            portCapacity.set(ni, grp?.portCount ?? NODE_ROLE_META[nodes[ni].role].defaultPortCount)
        }
        const usedPorts = new Map<number, number>() // nodeIdx → used count

        for (const rule of config.linkRules) {
            const srcIndices = nodeIndicesByRole.get(rule.sourceRole) ?? []
            const tgtIndices = nodeIndicesByRole.get(rule.targetRole) ?? []
            if (!srcIndices.length || !tgtIndices.length) { continue }

            const pairs: [number, number][] = []

            switch (rule.pattern) {
                case 'custom': // deprecated — falls through to full-mesh
                case 'full-mesh':
                    if (rule.sourceRole === rule.targetRole) {
                        for (let i = 0; i < srcIndices.length; i++) {
                            for (let j = i + 1; j < srcIndices.length; j++) {
                                pairs.push([srcIndices[i], srcIndices[j]])
                            }
                        }
                    } else {
                        for (const s of srcIndices) {
                            for (const t of tgtIndices) { pairs.push([s, t]) }
                        }
                    }
                    break
                case 'ring': {
                    const ring = rule.sourceRole === rule.targetRole
                        ? srcIndices
                        : [...srcIndices, ...tgtIndices]
                    for (let i = 0; i < ring.length; i++) {
                        pairs.push([ring[i], ring[(i + 1) % ring.length]])
                    }
                    break
                }
                case 'dual-homed':
                    for (const t of tgtIndices) {
                        for (let i = 0; i < Math.min(2, srcIndices.length); i++) {
                            pairs.push([srcIndices[i], t])
                        }
                    }
                    break
            }

            for (const [si, ti] of pairs) {
                for (let li = 0; li < rule.linksPerPair; li++) {
                    const sUsed = usedPorts.get(si) ?? 0
                    const tUsed = usedPorts.get(ti) ?? 0
                    if (sUsed >= (portCapacity.get(si) ?? 0) || tUsed >= (portCapacity.get(ti) ?? 0)) { break }
                    const srcGroup = config.groups.find(g => g.role === nodes[si].role)
                    const tgtGroup = config.groups.find(g => g.role === nodes[ti].role)
                    const srcPort = this._generatePort(srcGroup?.vendor, sUsed, srcGroup?.speed ?? NODE_ROLE_META[nodes[si].role].defaultSpeed).label
                    const tgtPort = this._generatePort(tgtGroup?.vendor, tUsed, tgtGroup?.speed ?? NODE_ROLE_META[nodes[ti].role].defaultSpeed).label
                    links.push({ srcIdx: si, tgtIdx: ti, srcPort, tgtPort })
                    usedPorts.set(si, sUsed + 1)
                    usedPorts.set(ti, tUsed + 1)
                }
            }
        }

        // Populate usedPorts on each node
        for (let ni = 0; ni < nodes.length; ni++) {
            nodes[ni].usedPorts = usedPorts.get(ni) ?? 0
        }

        return { nodes, links }
    }

    // ── Vendor-specific port naming ──────────────────────────────────────────

    private _generatePort (vendor: string | undefined, portIndex: number, speed?: PortSpeed): { id: string; label: string } {
        return generatePort(vendor, portIndex, speed)
    }

    buildCustomTopology (config: BuilderConfig): void {
        const now = new Date().toISOString()
        const preview = this.computeTopologyPreview(config)

        // Build full TopologyNode[] from preview positions
        const allNodes: TopologyNode[] = []
        const nodeIdByIdx = new Map<number, string>()

        for (let ni = 0; ni < preview.nodes.length; ni++) {
            const pn = preview.nodes[ni]
            const group = config.groups.find(g => g.role === pn.role)!
            const roleMeta = NODE_ROLE_META[pn.role]
            const portCount = group.portCount ?? roleMeta.defaultPortCount
            const speed = group.speed ?? roleMeta.defaultSpeed
            const vendor = group.vendor
            const isJuniper = vendor?.toLowerCase() === 'juniper'

            const id = uuid()
            nodeIdByIdx.set(ni, id)

            const ports: NodePort[] = []
            for (let p = 0; p < portCount; p++) {
                const { id: portId, label: portLabel } = this._generatePort(vendor, p, speed)
                ports.push({ id: portId, label: portLabel, enabled: true, speed })
            }

            // Default mgmt IP — sequential out of 192.168.1.0/24. Lets the
            // generated config header carry a real management address and
            // gives Test SSH / Show Version a starting target. The operator
            // can override per-node from the Info tab afterward.
            const mgmtIp = `192.168.1.${(ni + 1) % 256}/24`

            allNodes.push({
                id, type: roleMeta.defaultType, label: pn.label,
                x: pn.x, y: pn.y,
                status: 'stopped', ports, mapped: false,
                vendor: group.vendor, model: group.model,
                switchFamily: isJuniper ? 'QFX' as SwitchFamily : undefined,
                vlans: group.vlans ? group.vlans.map(v => ({ ...v })) : undefined,
                role: group.role,
                mgmtIp,
            })
        }

        // ── Protocol-specific auto-assignment ──
        const proto = config.underlayProtocol

        if (proto === 'ebgp') {
            // eBGP: unique ASN per node
            const spineAsnStart = config.spineAsnStart ?? 65000
            const leafAsnStart  = config.leafAsnStart ?? 65100
            let spineIdx = 0, leafIdx = 0, otherIdx = 0
            for (const node of allNodes) {
                if (node.role === 'spine' || node.role === 'super-spine') {
                    node.asn = spineAsnStart + spineIdx++
                } else if (node.role === 'leaf' || node.role === 'border-leaf' || node.role === 'tor') {
                    node.asn = leafAsnStart + leafIdx++
                } else {
                    node.asn = leafAsnStart + 200 + otherIdx++
                }
            }
        }

        if (proto === 'ibgp-rr') {
            // iBGP-RR: same ASN for all nodes + OSPF area 0 for IGP reachability
            const sharedAsn = config.spineAsnStart ?? 65000
            for (const node of allNodes) {
                node.asn = sharedAsn
                node.ospfArea = 0
            }
        }

        if (proto === 'ibgp-fullmesh') {
            // iBGP fullmesh as the underlay: same ASN everywhere, no need
            // for an IGP since every node has a BGP session to every other.
            const sharedAsn = config.spineAsnStart ?? 65000
            for (const node of allNodes) {
                node.asn = sharedAsn
            }
        }

        // Overlay BGP — dual-AS deployments need a per-node overlayAsn so the
        // emitter adds `local-as <overlayAsn>` to the OVERLAY BGP group. The
        // underlay ASNs (set above) stay intact; only the OVERLAY peer-AS
        // changes via local-as.
        if (config.overlayEnabled && config.overlayAsn) {
            for (const node of allNodes) {
                node.overlayAsn = config.overlayAsn
            }
        }

        if (proto === 'ospf' || proto === 'ospfv3') {
            // OSPF: spines in area 0, leaves in area 0 (single-area default)
            for (const node of allNodes) {
                node.ospfArea = 0
            }
        }

        if (proto === 'isis') {
            // IS-IS: spines Level 2, leaves L1/L2
            let sidIdx = 1
            for (const node of allNodes) {
                if (node.role === 'spine' || node.role === 'super-spine') {
                    node.isisLevel = 2
                } else if (node.role === 'leaf' || node.role === 'border-leaf' || node.role === 'tor') {
                    node.isisLevel = 12 // L1/L2
                } else {
                    node.isisLevel = 2
                }
                node.nodeSid = sidIdx++
            }
        }

        // Build full TopologyLink[] from preview links
        const allLinks: TopologyLink[] = []
        const usedPorts = new Map<string, number>()

        for (const pl of preview.links) {
            const srcId = nodeIdByIdx.get(pl.srcIdx)!
            const tgtId = nodeIdByIdx.get(pl.tgtIdx)!
            const srcNode = allNodes.find(n => n.id === srcId)!
            const tgtNode = allNodes.find(n => n.id === tgtId)!

            const srcPortIdx = usedPorts.get(srcId) ?? 0
            const tgtPortIdx = usedPorts.get(tgtId) ?? 0
            if (srcPortIdx >= srcNode.ports.length || tgtPortIdx >= tgtNode.ports.length) { continue }

            allLinks.push({
                id: uuid(),
                type: 'ethernet',
                sourceNodeId: srcId,
                sourcePortId: srcNode.ports[srcPortIdx].id,
                targetNodeId: tgtId,
                targetPortId: tgtNode.ports[tgtPortIdx].id,
            })
            usedPorts.set(srcId, srcPortIdx + 1)
            usedPorts.set(tgtId, tgtPortIdx + 1)
        }

        // Preserve T5-stitching state across rebuilds. The wizard models
        // groups + links — it has no UI for VrfDefinitions, policies, or
        // ESI-LAGs, so without this they'd vanish on every Build. Operator
        // forking a T5 template and clicking through the wizard expects the
        // stitching VRFs + policies to survive even though the per-node
        // ASNs and IPs get regenerated. Same for ESI-LAGs.
        // Deep-cloned for the same reason loadTemplate clones — emit-time
        // mutations shouldn't leak back into the source.
        const prevT5 = this.topology as any
        const carriedVrfs = prevT5.vrfs?.length ? JSON.parse(JSON.stringify(prevT5.vrfs)) : undefined
        const carriedPolicies = prevT5.policies?.length ? JSON.parse(JSON.stringify(prevT5.policies)) : undefined
        const carriedEsiLags = prevT5.esiLags?.length ? JSON.parse(JSON.stringify(prevT5.esiLags)) : undefined

        // Commit topology
        const topo: Topology = {
            id: uuid(),
            name: config.name,
            nodes: allNodes,
            links: allLinks,
            createdAt: now,
            updatedAt: now,
            // Store BGP/EVPN config hints for _regenerateConfigs()
            underlayProtocol: config.underlayProtocol && config.underlayProtocol !== 'none'
                ? config.underlayProtocol : undefined,
            overlayProtocol: config.overlayProtocol,
            overlayEnabled: config.overlayEnabled || undefined,
            vniBase: config.vniBase,
            // iBGP mesh scope: only relevant when overlay protocol is ibgp-fullmesh
            // OR underlay is ibgp-fullmesh. Persisted on topology so the emitter's
            // overlay-neighbor derivation picks leaf-only vs full mesh correctly.
            ibgpScope: config.ibgpScope,
            irbEnabled: config.irbEnabled,
            irbMode: config.irbMode,
            irbGatewayBase: config.irbGatewayBase,
            macVrfEnabled: config.macVrfEnabled,
            macVrfServiceType: config.macVrfServiceType,
            oismEnabled: config.oismEnabled,
            telemetryEnabled: config.telemetryEnabled,
            telemetryConfig: config.telemetryConfig,
            ...(carriedVrfs ? { vrfs: carriedVrfs } as any : {}),
            ...(carriedPolicies ? { policies: carriedPolicies } as any : {}),
            ...(carriedEsiLags ? { esiLags: carriedEsiLags } as any : {}),
        }

        this._history = []; this._future = []
        this._topology$.next(topo)
        this._selectedNode$.next(null)
        this._selectedLink$.next(null)

        // Auto-address after topology is set
        if (config.ipConfig.autoAssign) {
            const mode = config.ipConfig.mode
            if (mode === 'ipv4' || mode === 'dual') {
                this.autoAddressLinks(false, config.ipConfig.ipv4Base)
                this.autoAssignLoopbacks(false, config.ipConfig.loopbackV4)
            }
            if (mode === 'ipv6' || mode === 'dual') {
                this.autoAddressLinksV6(
                    mode === 'ipv6',
                    config.ipConfig.ipv6Base,
                )
                this.autoAssignLoopbacksV6(
                    mode === 'ipv6',
                    config.ipConfig.loopbackV6,
                )
            }
        }

        // Apply service profile (VLANs + port modes) before config generation
        if (config.serviceProfileId) {
            this.applyServiceProfile(config.serviceProfileId, true, false)
        }

        // Generate vendor configs (must run AFTER service profile so configs include VLANs/port modes)
        if (config.generateConfigs) {
            this._regenerateConfigs()
        }
    }

    // ── Build from network discovery (LLDP) ───────────────────────────────────

    /**
     * Build (or extend) the topology from a network-discovery result.
     * Creates one TopologyNode per discovered device and one TopologyLink per
     * LLDP adjacency. Existing nodes with matching hostnames are updated in
     * place rather than duplicated.
     *
     * @param devices Discovered devices (hostname, mgmtIp, vendor, model, interfaces).
     * @param links   LLDP adjacencies between hostnames + interface names.
     * @param opts.replace        If true, wipe the current topology first. Default: false.
     * @param opts.sshUsername    Carry these creds onto every newly-created node.
     * @param opts.sshPassword
     * @returns Summary counts.
     */
    buildFromDiscovery (
        devices: Array<{ hostname: string; mgmtIp: string; vendor: string; model: string; interfaces: string[]; aliases?: string[] }>,
        links: Array<{ srcHost: string; srcInterface: string; dstHost: string; dstInterface: string }>,
        opts: { replace?: boolean; sshUsername?: string; sshPassword?: string } = {},
    ): { nodesAdded: number; nodesUpdated: number; linksAdded: number; linksSkipped: number } {
        // Snapshot starting state
        const startNodes: TopologyNode[] = opts.replace ? [] : [...this.topology.nodes]
        const startLinks: TopologyLink[] = opts.replace ? [] : [...this.topology.links]

        // hostname/IP/short-name → node lookup table.
        //
        // LLDP frequently reports the neighbor system-name as an FQDN
        // (`spine-1.lab.example.com`), but the local node label may be the
        // short form (`spine-1`) or vice versa. Also, some LLDP variants
        // report the management IP instead of the hostname. Register every
        // plausible key for each node so cross-form lookups work.
        const byHost = new Map<string, TopologyNode>()
        const shortName = (s: string): string => (s ?? '').toLowerCase().split('.')[0]
        const registerNode = (n: TopologyNode): void => {
            const labelLower = (n.label || '').toLowerCase()
            if (labelLower && !byHost.has(labelLower)) { byHost.set(labelLower, n) }
            const sn = shortName(labelLower)
            if (sn && sn !== labelLower && !byHost.has(sn)) { byHost.set(sn, n) }
            const ip = (n.mgmtIp || '').toLowerCase()
            if (ip && !byHost.has(ip)) { byHost.set(ip, n) }
        }
        for (const n of startNodes) { registerNode(n) }

        // Heuristic role inference from hostname / model
        const inferRole = (hostname: string, model: string): NodeRole => {
            const h = (hostname || '').toLowerCase()
            const m = (model || '').toLowerCase()
            if (h.includes('super-spine') || h.includes('superspine')) { return 'super-spine' }
            if (h.includes('spine') || /(^|[-_])sp\d/.test(h))         { return 'spine' }
            if (h.includes('border-leaf') || h.includes('borderleaf')) { return 'border-leaf' }
            if (h.includes('leaf') || /(^|[-_])lf\d/.test(h))          { return 'leaf' }
            if (h.includes('tor'))                                     { return 'tor' }
            if (h.includes('core'))                                    { return 'core' }
            if (h.includes('agg'))                                     { return 'aggregation' }
            if (h.includes('access'))                                  { return 'access' }
            // Cisco-style fabric clues from model when hostname is opaque
            if (m.includes('qfx10') || m.includes('9500') || m.includes('7800')) { return 'spine' }
            if (m.includes('qfx5') || m.includes('9300') || m.includes('7300'))  { return 'leaf' }
            return 'custom'
        }

        // Maps role to (NodeType, layoutRow, displayLabel)
        const roleLayout: Record<NodeRole, { type: NodeType; row: number }> = {
            'super-spine': { type: 'router', row: 0 },
            'spine':       { type: 'router', row: 1 },
            'core':        { type: 'router', row: 1 },
            'aggregation': { type: 'switch', row: 2 },
            'border-leaf': { type: 'switch', row: 2 },
            'leaf':        { type: 'switch', row: 2 },
            'tor':         { type: 'switch', row: 3 },
            'access':      { type: 'switch', row: 3 },
            'gateway':     { type: 'router', row: 1 },
            'custom':      { type: 'switch', row: 2 },
        }

        const COL_W = 200             // horizontal spacing between nodes in a tier row
        const ROW_H = 220             // vertical spacing between tier rows (separate, non-overlapping)
        const WRAP_ROW_H = 160        // vertical offset between wrapped sub-rows of the same tier
        const MAX_COLS = 10           // wrap tier after this many nodes (more rows, less crowding)
        const X_ORIGIN = 120
        const Y_ORIGIN = 100

        // Build the in-memory node array
        const nodes: TopologyNode[] = [...startNodes]
        let nodesAdded = 0
        let nodesUpdated = 0

        // Fuzzy lookup: try the verbatim key, then short-name, then IP.
        // This is the SAME match policy used by inventory-mode discovery and
        // is what makes mixed-FQDN/short-name inventories link up correctly.
        const lookupNode = (rawKey: string): TopologyNode | undefined => {
            const k = (rawKey || '').toLowerCase()
            if (!k) { return undefined }
            return byHost.get(k) ?? byHost.get(shortName(k))
        }

        // Pass 1: create-or-update node per discovered device
        for (const dev of devices) {
            const key = (dev.hostname || dev.mgmtIp || '').toLowerCase()
            if (!key) { continue }
            // Match against verbatim, short-name, AND mgmt IP.
            const existing = lookupNode(key) ?? lookupNode(dev.mgmtIp)
            const role = inferRole(dev.hostname, dev.model)
            const meta = roleLayout[role] ?? roleLayout.custom

            if (existing) {
                // Merge: keep existing position, fill gaps in vendor/model/mgmtIp.
                const idx = nodes.findIndex(n => n.id === existing.id)
                if (idx >= 0) {
                    nodes[idx] = {
                        ...existing,
                        vendor: existing.vendor || dev.vendor,
                        model: existing.model || dev.model,
                        mgmtIp: existing.mgmtIp || dev.mgmtIp,
                        role: existing.role ?? role,
                        mapped: true,
                        mappedBy: existing.mappedBy ?? 'hostname',
                        sshUsername: existing.sshUsername || opts.sshUsername,
                        sshPassword: existing.sshPassword || opts.sshPassword,
                    }
                    nodesUpdated++
                    // Re-register so the merged version is reachable via the
                    // discovered device's keys too (e.g. existing label is
                    // "Spine-2" but discovery just confirmed it's also
                    // "spine-2.englab.juniper.net").
                    registerNode(nodes[idx])
                    if (key && !byHost.has(key)) { byHost.set(key, nodes[idx]) }
                }
            } else {
                const ports: NodePort[] = (dev.interfaces?.length
                    ? dev.interfaces
                    : DEFAULT_PORTS[meta.type].map(p => p.label)
                ).map(label => ({ id: uuid(), label, enabled: true }))

                const node: TopologyNode = {
                    id: uuid(),
                    type: meta.type,
                    label: dev.hostname || dev.mgmtIp,
                    x: 0, y: 0,                            // laid out below
                    status: 'stopped',
                    ports,
                    vendor: dev.vendor,
                    model: dev.model,
                    mgmtIp: dev.mgmtIp,
                    role,
                    mapped: true,
                    mappedBy: 'hostname',
                    sshUsername: opts.sshUsername,
                    sshPassword: opts.sshPassword,
                }
                nodes.push(node)
                registerNode(node)             // registers verbatim + short + IP
                if (key && !byHost.has(key)) { byHost.set(key, node) }
                // Register every BFS-collected alias too so links that
                // reference this device by FQDN/sys-name resolve even when
                // BFS reached it via mgmt IP (and vice versa).
                for (const alias of (dev.aliases ?? [])) {
                    const a = (alias || '').toLowerCase()
                    if (a && !byHost.has(a)) { byHost.set(a, node) }
                    const sa = shortName(a)
                    if (sa && !byHost.has(sa)) { byHost.set(sa, node) }
                }
                nodesAdded++
            }
        }

        // Pass 2: layout newly-added nodes by role row + column index.
        // Existing nodes keep their positions. Each tier row wraps at MAX_COLS
        // and every tier is centered horizontally against the widest tier —
        // so 4 spines sit centered over a row of 40 leaves, not jammed at the
        // left edge.
        const existingIds = new Set(startNodes.map(n => n.id))
        const newNodes = nodes.filter(n => !existingIds.has(n.id))

        // Group new nodes by their tier row, preserving creation order.
        const tierGroups = new Map<number, TopologyNode[]>()
        for (const n of newNodes) {
            const role = (n.role ?? 'custom') as NodeRole
            const row = (roleLayout[role] ?? roleLayout.custom).row
            if (!tierGroups.has(row)) { tierGroups.set(row, []) }
            tierGroups.get(row)!.push(n)
        }

        // Width of the widest sub-row across all tiers (after wrapping).
        // Used as the reference for centering every tier.
        let canvasCols = 0
        for (const group of tierGroups.values()) {
            canvasCols = Math.max(canvasCols, Math.min(group.length, MAX_COLS))
        }
        if (canvasCols === 0) { canvasCols = 1 }
        const canvasWidthPx = (canvasCols - 1) * COL_W

        // Position nodes row-by-row. Place each tier (possibly wrapped) and
        // advance the Y cursor by enough rows to contain it plus a tier gap.
        const sortedTiers = [...tierGroups.keys()].sort((a, b) => a - b)
        let yCursor = Y_ORIGIN
        for (const tier of sortedTiers) {
            const group = tierGroups.get(tier)!
            const subRows = Math.ceil(group.length / MAX_COLS)
            for (let i = 0; i < group.length; i++) {
                const subRow = Math.floor(i / MAX_COLS)
                const colInSubRow = i % MAX_COLS
                // Count of nodes on THIS sub-row (last sub-row may be shorter)
                const nodesOnThisSubRow = Math.min(MAX_COLS, group.length - subRow * MAX_COLS)
                const subRowWidthPx = (nodesOnThisSubRow - 1) * COL_W
                const subRowLeft = X_ORIGIN + (canvasWidthPx - subRowWidthPx) / 2
                group[i].x = subRowLeft + colInSubRow * COL_W
                group[i].y = yCursor + subRow * WRAP_ROW_H
            }
            yCursor += Math.max(1, subRows) * WRAP_ROW_H + ROW_H
        }

        // Pass 3: convert LLDP adjacencies into TopologyLinks.
        // De-dupe by canonical endpoint pair so A↔B and B↔A don't both appear.
        const newLinks: TopologyLink[] = [...startLinks]
        const usedPorts = new Set<string>()
        for (const l of newLinks) {
            usedPorts.add(`${l.sourceNodeId}|${l.sourcePortId}`)
            usedPorts.add(`${l.targetNodeId}|${l.targetPortId}`)
        }
        const linkPairSeen = new Set<string>()
        for (const l of newLinks) {
            const a = `${l.sourceNodeId}|${l.sourcePortId}`
            const b = `${l.targetNodeId}|${l.targetPortId}`
            linkPairSeen.add(a < b ? `${a}::${b}` : `${b}::${a}`)
        }

        // Find-or-create a port on a node by interface label (case-insensitive).
        // LLDP gives real iface names; if the node was pre-existing and has only
        // generic ports, we add the iface as a fresh port so the link can latch.
        // When ifaceLabel is empty (e.g. LLDP returned a description we
        // rejected), pick the first port not already bound to a link instead
        // of creating a port with a blank label.
        const findOrAddPort = (node: TopologyNode, ifaceLabel: string): NodePort => {
            // Empty label → pick first unused port; if all are used, create a
            // synthetic placeholder so the link still renders.
            if (!ifaceLabel || !ifaceLabel.trim()) {
                for (const p of node.ports) {
                    if (!usedPorts.has(`${node.id}|${p.id}`)) { return p }
                }
                const placeholder: NodePort = {
                    id: uuid(), label: `port-${node.ports.length + 1}`, enabled: true,
                }
                node.ports.push(placeholder)
                return placeholder
            }
            const target = ifaceLabel.toLowerCase()
            const targetNorm = target.replace(/[-_/]/g, '')
            // 1) exact (case-insensitive)
            for (const p of node.ports) {
                if ((p.label || '').toLowerCase() === target) { return p }
            }
            // 2) normalized (handles et-0/0/0 vs et0/0/0)
            for (const p of node.ports) {
                if ((p.label || '').toLowerCase().replace(/[-_/]/g, '') === targetNorm) { return p }
            }
            // 3) create
            const fresh: NodePort = { id: uuid(), label: ifaceLabel, enabled: true }
            node.ports.push(fresh)
            return fresh
        }

        let linksAdded = 0
        let linksSkipped = 0
        // Track which adjacencies failed to resolve so we can log a useful
        // diagnostic when 0 links land — usually means LLDP-reported
        // hostnames don't match any inventory entry.
        const unresolvedHosts = new Set<string>()
        for (const adj of links) {
            const src = lookupNode(adj.srcHost)
            const dst = lookupNode(adj.dstHost)
            if (!src || !dst || src.id === dst.id) {
                if (!src) { unresolvedHosts.add(adj.srcHost) }
                if (!dst) { unresolvedHosts.add(adj.dstHost) }
                linksSkipped++; continue
            }
            const srcPort = findOrAddPort(src, adj.srcInterface)
            const dstPort = findOrAddPort(dst, adj.dstInterface)
            const a = `${src.id}|${srcPort.id}`
            const b = `${dst.id}|${dstPort.id}`
            const pair = a < b ? `${a}::${b}` : `${b}::${a}`
            if (linkPairSeen.has(pair) || usedPorts.has(a) || usedPorts.has(b)) {
                linksSkipped++; continue
            }
            newLinks.push({
                id: uuid(),
                type: 'ethernet',
                sourceNodeId: src.id,
                sourcePortId: srcPort.id,
                targetNodeId: dst.id,
                targetPortId: dstPort.id,
            })
            linkPairSeen.add(pair)
            usedPorts.add(a); usedPorts.add(b)
            linksAdded++
        }

        // Surface a debug log when nothing linked — pinpoints unresolved
        // hostnames so the user knows why their canvas stayed empty.
        if (linksAdded === 0 && unresolvedHosts.size > 0) {
            console.warn(
                `[buildFromDiscovery] 0 links added — ${unresolvedHosts.size} LLDP hostname(s) ` +
                `did not match any node in inventory: ${[...unresolvedHosts].slice(0, 8).join(', ')}` +
                (unresolvedHosts.size > 8 ? ` …and ${unresolvedHosts.size - 8} more` : '') +
                `. Available node labels: ${[...nodes].slice(0, 8).map(n => n.label).join(', ')}`,
            )
        }

        // Commit
        this._patch({ nodes, links: newLinks })
        return { nodesAdded, nodesUpdated, linksAdded, linksSkipped }
    }

    /**
     * Re-flow ALL existing nodes into a clean layout. Supported modes:
     *   - 'hierarchical' (default) — tier rows with barycenter sort
     *   - 'grid'                   — sqrt(N) × sqrt(N) grid
     *   - 'circular'               — evenly spaced ring
     *   - 'force'                  — spring simulation (Fruchterman-Reingold)
     *
     * Useful after incremental discovery left the canvas crowded, or when
     * nodes have been added/removed and you want a clean reset.
     */
    relayoutAll (mode: 'hierarchical' | 'grid' | 'circular' | 'force' | 'radial' = 'hierarchical'): { moved: number } {
        const nodes = [...this.topology.nodes]
        if (!nodes.length) { return { moved: 0 } }

        let moved = 0
        const before = nodes.map(n => ({ id: n.id, x: n.x, y: n.y }))

        if (mode === 'grid')          { this._layoutGrid(nodes) }
        else if (mode === 'circular') { this._layoutCircular(nodes) }
        else if (mode === 'force')    { this._layoutForce(nodes) }
        else if (mode === 'radial')   { this._layoutRadial(nodes) }
        else                          { this._layoutHierarchical(nodes) }

        // Count actually-moved nodes (some may have stayed put within rounding).
        for (let i = 0; i < nodes.length; i++) {
            if (nodes[i].x !== before[i].x || nodes[i].y !== before[i].y) { moved++ }
        }

        // Replace nodes array (fresh ref so change-detection fires).
        this._patch({ nodes: [...nodes] })
        return { moved }
    }

    /** Radial: most-connected node in the centre, BFS rings around it. */
    private _layoutRadial (nodes: TopologyNode[]): void {
        const { positions } = radialLayout({ ...this.topology, nodes })
        const byId = new Map(positions.map(p => [p.id, p]))
        for (const n of nodes) {
            const p = byId.get(n.id)
            if (p) { n.x = p.x; n.y = p.y }
        }
    }

    /** Simple grid layout: sqrt(N) cols, fixed cell size. */
    private _layoutGrid (nodes: TopologyNode[]): void {
        const COL_W = 200, ROW_H = 180, X_ORIGIN = 120, Y_ORIGIN = 100
        const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)))
        for (let i = 0; i < nodes.length; i++) {
            const r = Math.floor(i / cols)
            const c = i % cols
            nodes[i].x = X_ORIGIN + c * COL_W
            nodes[i].y = Y_ORIGIN + r * ROW_H
        }
    }

    /** Circular: nodes evenly spaced around a ring. Radius scales with N. */
    private _layoutCircular (nodes: TopologyNode[]): void {
        const N = nodes.length
        const radius = Math.max(200, N * 22)            // scale with node count
        const cx = 120 + radius                         // center x
        const cy = 100 + radius                         // center y
        const angleStep = (Math.PI * 2) / N
        for (let i = 0; i < N; i++) {
            const angle = -Math.PI / 2 + i * angleStep  // start at top, go clockwise
            nodes[i].x = cx + radius * Math.cos(angle)
            nodes[i].y = cy + radius * Math.sin(angle)
        }
    }

    /**
     * Force-directed layout (lightweight Fruchterman-Reingold).
     * - Every pair of nodes repels (Coulomb-like)
     * - Each link pulls its endpoints together (Hooke-like spring)
     * - Iterates with cooling temperature so the system settles
     *
     * Tuned for 10–200 nodes. Above that consider a worker; for now we
     * cap iterations so the UI thread stays responsive.
     */
    private _layoutForce (nodes: TopologyNode[]): void {
        const N = nodes.length
        if (N < 2) { return }

        // Seed positions: scatter randomly inside a square of side ~ k*sqrt(N).
        const k = 200
        const side = k * Math.sqrt(N)
        const cx = 120 + side / 2
        const cy = 100 + side / 2
        const idIdx = new Map<string, number>()
        for (let i = 0; i < N; i++) {
            idIdx.set(nodes[i].id, i)
            nodes[i].x = cx + (Math.random() - 0.5) * side
            nodes[i].y = cy + (Math.random() - 0.5) * side
        }

        // Precompute adjacency (link list for spring forces)
        const links = this.topology.links
            .map(l => [idIdx.get(l.sourceNodeId), idIdx.get(l.targetNodeId)])
            .filter((p): p is [number, number] => p[0] != null && p[1] != null)

        const ITERATIONS = Math.min(200, 100 + N * 2)
        const area = side * side
        const naturalLength = Math.sqrt(area / N)        // ideal edge length
        let temperature = side / 10                      // initial step cap

        for (let iter = 0; iter < ITERATIONS; iter++) {
            // displacement accumulator
            const dx = new Array(N).fill(0)
            const dy = new Array(N).fill(0)

            // Repulsion: every node pushes every other node away (O(N²)).
            for (let i = 0; i < N; i++) {
                for (let j = i + 1; j < N; j++) {
                    let ddx = nodes[i].x - nodes[j].x
                    let ddy = nodes[i].y - nodes[j].y
                    let dist = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01
                    const force = (naturalLength * naturalLength) / dist
                    ddx = (ddx / dist) * force
                    ddy = (ddy / dist) * force
                    dx[i] += ddx; dy[i] += ddy
                    dx[j] -= ddx; dy[j] -= ddy
                }
            }
            // Attraction: each link pulls endpoints together.
            for (const [a, b] of links) {
                let ddx = nodes[a].x - nodes[b].x
                let ddy = nodes[a].y - nodes[b].y
                const dist = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01
                const force = (dist * dist) / naturalLength
                ddx = (ddx / dist) * force
                ddy = (ddy / dist) * force
                dx[a] -= ddx; dy[a] -= ddy
                dx[b] += ddx; dy[b] += ddy
            }
            // Apply, capped by current temperature (cooling schedule).
            for (let i = 0; i < N; i++) {
                const disp = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 0.01
                const capped = Math.min(disp, temperature)
                nodes[i].x += (dx[i] / disp) * capped
                nodes[i].y += (dy[i] / disp) * capped
            }
            // Linear cooling
            temperature = Math.max(0.5, temperature * (1 - iter / ITERATIONS))
        }
        // Translate so min(x,y) is at the origin offset (canvas coords are positive).
        let minX = Infinity, minY = Infinity
        for (const n of nodes) {
            if (n.x < minX) { minX = n.x }
            if (n.y < minY) { minY = n.y }
        }
        const tx = 120 - minX
        const ty = 100 - minY
        for (const n of nodes) { n.x += tx; n.y += ty }
    }

    /** Hierarchical (tier-row) layout — extracted from the previous relayoutAll. */
    private _layoutHierarchical (nodes: TopologyNode[]): void {
        if (!nodes.length) { return }

        // Same role → tier mapping the build uses. Mirrored here to keep the
        // re-layout self-contained (callers don't have to pass a config).
        const roleLayout: Record<string, { row: number }> = {
            'super-spine': { row: 0 },
            'spine':       { row: 1 },
            'core':        { row: 1 },
            'aggregation': { row: 2 },
            'border-leaf': { row: 2 },
            'leaf':        { row: 2 },
            'tor':         { row: 3 },
            'access':      { row: 3 },
            'gateway':     { row: 1 },
            'custom':      { row: 2 },
        }
        // Heuristic role inference for nodes that don't have a role tag.
        const inferRole = (n: { role?: string; label?: string; type: string; model?: string }): string => {
            if (n.role && n.role !== 'custom') { return n.role }
            const h = (n.label || '').toLowerCase()
            const m = (n.model || '').toLowerCase()
            if (h.includes('super-spine') || h.includes('superspine')) { return 'super-spine' }
            if (h.includes('spine'))                                    { return 'spine' }
            if (h.includes('border-leaf') || h.includes('borderleaf'))  { return 'border-leaf' }
            if (h.includes('leaf'))                                     { return 'leaf' }
            if (h.includes('tor'))                                      { return 'tor' }
            if (h.includes('core'))                                     { return 'core' }
            if (h.includes('agg'))                                      { return 'aggregation' }
            if (h.includes('access'))                                   { return 'access' }
            if (m.includes('qfx10') || m.includes('9500') || m.includes('7800')) { return 'spine' }
            if (m.includes('qfx5') || m.includes('9300') || m.includes('7300'))  { return 'leaf' }
            return 'custom'
        }

        const COL_W = 200
        const ROW_H = 220
        const WRAP_ROW_H = 160
        const MAX_COLS = 10
        const X_ORIGIN = 120
        const Y_ORIGIN = 100

        // Group every node by inferred tier row.
        const tierGroups = new Map<number, TopologyNode[]>()
        for (const n of nodes) {
            const role = inferRole(n)
            const row = (roleLayout[role] ?? roleLayout.custom).row
            if (!tierGroups.has(row)) { tierGroups.set(row, []) }
            tierGroups.get(row)!.push(n)
        }

        // ── Barycenter sort: minimize edge crossings between adjacent tiers ──
        //
        // For each pair of tiers (top→bottom and bottom→top), reorder the
        // lower tier's nodes by the mean column index of their connections
        // in the upper tier. Iterates a few sweeps to stabilize. This is
        // the same algorithm graphviz / dagre use for layered graph layout.
        //
        // Effect on a 4-spine 30-leaf Clos: leaves reorder so that leaves
        // connected to spine-1 cluster on the left, spine-2 next, etc —
        // dramatically cuts edge crossings without changing topology.
        const sortedTierIds = [...tierGroups.keys()].sort((a, b) => a - b)
        if (sortedTierIds.length >= 2 && this.topology.links.length > 0) {
            // node.id → adjacency set (counts duplicates, used for barycenter)
            const adjByNode = new Map<string, string[]>()
            for (const l of this.topology.links) {
                if (!adjByNode.has(l.sourceNodeId)) { adjByNode.set(l.sourceNodeId, []) }
                if (!adjByNode.has(l.targetNodeId)) { adjByNode.set(l.targetNodeId, []) }
                adjByNode.get(l.sourceNodeId)!.push(l.targetNodeId)
                adjByNode.get(l.targetNodeId)!.push(l.sourceNodeId)
            }
            const barycenter = (n: TopologyNode, peerTier: TopologyNode[]): number => {
                const peerIdx = new Map<string, number>()
                peerTier.forEach((p, i) => peerIdx.set(p.id, i))
                const adj = adjByNode.get(n.id) ?? []
                const cols = adj.map(id => peerIdx.get(id)).filter((x): x is number => x != null)
                if (!cols.length) { return Number.MAX_SAFE_INTEGER } // floats to the right
                return cols.reduce((a, b) => a + b, 0) / cols.length
            }
            // 4 sweeps: down, up, down, up — usually converges in 2.
            for (let sweep = 0; sweep < 4; sweep++) {
                const tierOrder = sweep % 2 === 0 ? sortedTierIds : [...sortedTierIds].reverse()
                for (let i = 1; i < tierOrder.length; i++) {
                    const peer = tierGroups.get(tierOrder[i - 1])!
                    const me = tierGroups.get(tierOrder[i])!
                    me.sort((a, b) => barycenter(a, peer) - barycenter(b, peer))
                }
            }
        }

        // Find widest tier (after wrapping) to center every other tier against.
        let canvasCols = 0
        for (const group of tierGroups.values()) {
            canvasCols = Math.max(canvasCols, Math.min(group.length, MAX_COLS))
        }
        if (canvasCols === 0) { canvasCols = 1 }
        const canvasWidthPx = (canvasCols - 1) * COL_W

        // Position each tier; advance Y cursor enough to clear wrapped sub-rows.
        let yCursor = Y_ORIGIN
        for (const tier of sortedTierIds) {
            const group = tierGroups.get(tier)!
            const subRows = Math.ceil(group.length / MAX_COLS)
            for (let i = 0; i < group.length; i++) {
                const subRow = Math.floor(i / MAX_COLS)
                const colInSubRow = i % MAX_COLS
                const nodesOnThisSubRow = Math.min(MAX_COLS, group.length - subRow * MAX_COLS)
                const subRowWidthPx = (nodesOnThisSubRow - 1) * COL_W
                const subRowLeft = X_ORIGIN + (canvasWidthPx - subRowWidthPx) / 2
                group[i].x = subRowLeft + colInSubRow * COL_W
                group[i].y = yCursor + subRow * WRAP_ROW_H
            }
            yCursor += Math.max(1, subRows) * WRAP_ROW_H + ROW_H
        }
        // No _patch here — the dispatcher (relayoutAll) commits and counts moves.
    }

    // ── Service Profiles ──────────────────────────────────────────────────────

    /**
     * Bulk-assign a routing protocol to topology nodes.
     * Clears previous protocol fields and sets new ones based on role.
     * @param nodeIds  If provided, only apply to these nodes; otherwise apply to all.
     * @returns Number of nodes affected.
     */
    applyProtocol (
        proto: 'none' | 'ebgp' | 'ibgp-rr' | 'ibgp-fullmesh' | 'ospf' | 'ospfv3' | 'isis',
        config: {
            spineAsnStart?: number; leafAsnStart?: number; ospfArea?: number; isisLevel?: 1 | 2 | 12;
            srMpls?: boolean; srv6?: boolean; srgbStart?: number; srgbEnd?: number; srv6LocatorBase?: string;
            /** For ibgp-fullmesh only. 'all' = every node peers with every
             *  other; 'leaf-only' = only leaves form the EVPN mesh, spines
             *  stay as pure IP transit. Persisted to topology.ibgpScope. */
            ibgpScope?: 'all' | 'leaf-only';
            /** When true, nodes that ALREADY have node.asn set keep their
             *  current value — only nodes without an ASN get one assigned.
             *  Prevents the "applied protocol → pushed config → live device
             *  BGP reset" trap when bringing an existing fabric under the
             *  tool's management. Recommended default when ANY node in scope
             *  has an existing ASN. */
            keepExistingAsn?: boolean;
            /** When true (only honored for iBGP variants), this is treated as
             *  an OVERLAY protocol layered ON TOP of whatever underlay is
             *  already configured. Effect:
             *    • node.asn UNCHANGED — existing per-node ASNs preserved
             *    • node.overlayAsn = shared AS — what EVPN signaling uses
             *      via `local-as` override on the OVERLAY BGP group
             *    • topology.underlayProtocol UNCHANGED
             *    • topology.overlayEnabled = true
             *  The canonical EVPN-VXLAN deployment uses eBGP underlay + iBGP
             *  overlay; this lets the operator add the overlay piece without
             *  wiping the underlay they pulled / hand-set per node. */
            applyAsOverlay?: boolean;
        },
        nodeIds?: Set<string>,
    ): number {
        const asOverlay = config.applyAsOverlay === true
            && (proto === 'ibgp-rr' || proto === 'ibgp-fullmesh')
        const nodes = nodeIds?.size
            ? this.topology.nodes.filter(n => nodeIds.has(n.id))
            : this.topology.nodes

        // ── Overlay-only mode short-circuit ─────────────────────────────
        // For dual-AS deployments (eBGP underlay + iBGP overlay), this
        // mode lets the operator layer the EVPN signaling group on top
        // of the existing underlay without rewriting underlay state.
        if (asOverlay) {
            const sharedOverlayAsn = config.spineAsnStart ?? 65000
            const nonRoutingTypes = ['server', 'pc', 'host']
            // Set per-node overlay AS only — leave node.asn (underlay)
            // and topology.underlayProtocol UNTOUCHED.
            for (const n of nodes) {
                if (nonRoutingTypes.includes(n.type)) { continue }
                n.overlayAsn = sharedOverlayAsn
            }
            // Build the topology-patch explicitly. Pass overlayEnabled+ibgpScope
            // through the same _patch call as nodes so the BehaviorSubject
            // emit carries every change in one event — no chance the regen
            // sees an in-between state where overlayEnabled hasn't reached
            // it yet.
            const patch: Partial<Topology> = {
                nodes: [...this.topology.nodes],
                overlayEnabled: true,
                // Persist the overlay protocol so the emitter knows what
                // shape to give the OVERLAY BGP group. Without this,
                // overlayNeighbors derivation can't distinguish RR-mode
                // (peer with spines only) from fullmesh-mode (peer with
                // everyone) and falls back to role-based defaults.
                overlayProtocol: proto,
            }
            if (proto === 'ibgp-fullmesh') {
                patch.ibgpScope = config.ibgpScope ?? 'all'
            }
            this._patch(patch)
            console.log(
                `[applyProtocol] overlay-only: shared overlayAsn=${sharedOverlayAsn} ` +
                `on ${nodes.filter(n => !nonRoutingTypes.includes(n.type)).length} nodes; ` +
                `overlayEnabled=true; underlay (asn / underlayProtocol) preserved.`,
            )
            this._regenerateConfigs(true)
            return nodes.length
        }

        // ── Underlay-replacement mode (existing behavior) ───────────────
        // Persist ibgpScope on the topology so the emitter can scope the
        // overlay-neighbor derivation correctly on subsequent config regens.
        if (proto === 'ibgp-fullmesh') {
            this.topology.ibgpScope = config.ibgpScope ?? 'all'
        } else if (this.topology.ibgpScope) {
            // Clear the field when switching away from full mesh so a later
            // ibgp-rr / ebgp choice doesn't inherit a stale scope.
            this.topology.ibgpScope = undefined
        }
        this.topology.underlayProtocol = proto === 'none' ? undefined : proto

        // Infer role from label when no explicit role is set
        const role = (n: { role?: string; label: string; type: string }): string => {
            if (n.role && n.role !== 'custom') { return n.role }
            const lbl = n.label.toLowerCase()
            if (lbl.includes('super-spine')) { return 'super-spine' }
            if (lbl.includes('spine'))       { return 'spine' }
            if (lbl.includes('border-leaf') || lbl.includes('borderleaf')) { return 'border-leaf' }
            if (lbl.includes('leaf'))        { return 'leaf' }
            if (lbl.includes('tor'))         { return 'tor' }
            if (lbl.includes('core'))        { return 'core' }
            return 'custom'
        }

        // Only assign protocol fields to network devices, not servers/PCs/hosts
        const nonRoutingTypes = ['server', 'pc', 'host']

        // Snapshot the existing ASNs BEFORE clearing — needed for keepExistingAsn.
        const existingAsn = new Map<string, number>()
        for (const n of nodes) {
            if (n.asn != null && n.asn > 0) { existingAsn.set(n.id, n.asn) }
        }

        // Clear protocol-derived fields on ALL nodes (servers may have stale ASNs).
        // We keep asn off the clear list when keepExistingAsn is honored —
        // restoration happens immediately below.
        for (const n of nodes) {
            n.asn = undefined
            n.ospfArea = undefined
            n.isisLevel = undefined
            n.nodeSid = undefined
            n.srgbStart = undefined
            n.srgbEnd = undefined
            n.srv6Locator = undefined
        }

        const keepExisting = config.keepExistingAsn === true
        /** Should this node's ASN come from the existing value? True only
         *  when keepExisting is on AND the node had a value before clear. */
        const shouldKeep = (n: { id: string }): boolean =>
            keepExisting && existingAsn.has(n.id)

        if (proto === 'ebgp') {
            const spineAsnStart = config.spineAsnStart ?? 65000
            const leafAsnStart  = config.leafAsnStart ?? 65100
            let spineIdx = 0, leafIdx = 0, otherIdx = 0
            for (const n of nodes) {
                if (nonRoutingTypes.includes(n.type)) { continue }
                if (shouldKeep(n)) { n.asn = existingAsn.get(n.id); continue }
                const r = role(n)
                if (r === 'spine' || r === 'super-spine') { n.asn = spineAsnStart + spineIdx++ }
                else if (r === 'leaf' || r === 'border-leaf' || r === 'tor') { n.asn = leafAsnStart + leafIdx++ }
                else { n.asn = (leafAsnStart) + 200 + otherIdx++ }
            }
        } else if (proto === 'ibgp-rr' || proto === 'ibgp-fullmesh') {
            // Both iBGP variants nominally use a single shared AS. The
            // RR vs full-mesh distinction is in the EMITTER (cluster id +
            // route-reflector-client lines for RR mode); the ASN logic
            // is the same.
            //
            // keepExisting policy: honor the operator's intent universally.
            // If they checked the box, they're saying "do NOT overwrite my
            // ASN" — even if the devices are configured with different
            // per-node ASNs (which technically means they're running eBGP,
            // not iBGP, regardless of what the dropdown says). The emitter
            // walks per-link ASN comparisons and produces the right BGP
            // group config either way (ibgpNeighbors = same-AS peers,
            // ebgpNeighbors = different-AS peers). Letting keepExisting
            // override the protocol choice is the safer default — the user
            // can always switch the checkbox off if they want to FORCE a
            // re-numbering into a true iBGP fabric.
            const sharedAsn = config.spineAsnStart ?? 65000
            const mismatches: string[] = []
            for (const n of nodes) {
                if (nonRoutingTypes.includes(n.type)) { continue }
                // Do NOT set ospfArea — iBGP underlay doesn't need OSPF, and
                // setting it leaks into the emitter's OSPF-interface-map
                // population (which only checks `node.ospfArea != null`, not
                // whether OSPF is actually the chosen underlay). Result was
                // the user seeing both an iBGP BGP block AND an OSPF block
                // emitted in the same config.
                if (shouldKeep(n)) {
                    const existing = existingAsn.get(n.id) as number
                    n.asn = existing
                    if (existing !== sharedAsn) {
                        mismatches.push(`${n.label} (AS ${existing})`)
                    }
                    continue
                }
                n.asn = sharedAsn
            }
            if (mismatches.length) {
                console.warn(
                    `[applyProtocol] iBGP chosen but keep-existing preserved ` +
                    `per-node ASNs that differ from shared AS ${sharedAsn}: ` +
                    mismatches.join(', ') +
                    `. Emitter will produce eBGP-style sessions on links where ` +
                    `local-AS ≠ peer-AS. Uncheck "Keep existing ASNs" to force ` +
                    `a true iBGP renumbering.`,
                )
            }
        } else if (proto === 'ospf' || proto === 'ospfv3') {
            let sidIdx = 1
            for (const n of nodes) {
                if (nonRoutingTypes.includes(n.type)) { continue }
                n.ospfArea = config.ospfArea ?? 0
                // SR-MPLS with OSPF
                if (config.srMpls) {
                    n.nodeSid = sidIdx
                    n.srgbStart = config.srgbStart ?? 16000
                    n.srgbEnd = config.srgbEnd ?? 23999
                }
                // SRv6 with OSPF
                if (config.srv6) {
                    const base = config.srv6LocatorBase ?? 'fc00:0'
                    n.srv6Locator = `${base}:${sidIdx}::/48`
                }
                if (config.srMpls || config.srv6) { sidIdx++ }
            }
        } else if (proto === 'isis') {
            let sidIdx = 1
            for (const n of nodes) {
                if (nonRoutingTypes.includes(n.type)) { continue }
                const r = role(n)
                if (r === 'spine' || r === 'super-spine') { n.isisLevel = config.isisLevel ?? 2 }
                else if (r === 'leaf' || r === 'border-leaf' || r === 'tor') { n.isisLevel = 12 }
                else { n.isisLevel = config.isisLevel ?? 2 }
                // SR-MPLS (enabled when toggled on in dialog)
                if (config.srMpls) {
                    n.nodeSid = sidIdx
                    n.srgbStart = config.srgbStart ?? 16000
                    n.srgbEnd = config.srgbEnd ?? 23999
                }
                // SRv6
                if (config.srv6) {
                    const base = config.srv6LocatorBase ?? 'fc00:0'
                    n.srv6Locator = `${base}:${sidIdx}::/48`
                }
                sidIdx++
            }
        }

        const newUnderlay = proto === 'none' ? undefined : proto as any
        // IMPORTANT: `nodes` above may be a subset when nodeIds is provided
        // (scope = "selected"). We mutated those entries in place, but we must
        // still patch the FULL topology.nodes array back — otherwise _patch
        // replaces topology.nodes with the subset and drops every unselected
        // node. Use a fresh array reference so change detection fires.
        this._patch({ nodes: [...this.topology.nodes], underlayProtocol: newUnderlay })
        this._regenerateConfigs(true)
        return nodes.length
    }

    /**
     * Apply a service profile to the current topology.
     * Sets VLANs on all nodes and configures port modes based on role + link direction.
     * @param overwrite  If true, overwrites existing VLAN/port configs; otherwise skips already-configured ports.
     * @param regenConfigs  If true, regenerates vendor startup configs after applying.
     */
    applyServiceProfile (profileId: string, overwrite = false, regenConfigs = true): void {
        const profile = SERVICE_PROFILES.find(p => p.id === profileId)
        if (!profile) { return }

        const vlanTpl = VLAN_TEMPLATES.find(t => t.id === profile.vlanTemplateId)
        const vlans = vlanTpl ? vlanTpl.vlans.map(v => ({ ...v })) : []

        const topo = this.topology
        const links = topo.links

        // Record which profile was applied so subsequent builder opens can
        // re-seed the dropdown — otherwise the operator has to remember
        // which profile they picked when forking.
        topo.serviceProfileId = profileId

        // Propagate routing/EVPN flags from service profile to topology so
        // the emitter and overlay-neighbor logic see them. Each field is
        // applied only when the profile explicitly declares it — undeclared
        // fields preserve whatever the operator set elsewhere.
        if (profile.overlayEnabled != null) {
            topo.overlayEnabled = profile.overlayEnabled
        }
        if (profile.irbEnabled != null) {
            topo.irbEnabled = profile.irbEnabled
        }
        if (profile.irbMode) {
            topo.irbMode = profile.irbMode
        }
        if (profile.macVrfEnabled != null) {
            topo.macVrfEnabled = profile.macVrfEnabled
        }
        if (profile.macVrfServiceType) {
            topo.macVrfServiceType = profile.macVrfServiceType
        }
        if (profile.oismEnabled != null) {
            topo.oismEnabled = profile.oismEnabled
        }
        if (profile.ibgpScope) {
            topo.ibgpScope = profile.ibgpScope
        }
        if (profile.overlayProtocol) {
            topo.overlayProtocol = profile.overlayProtocol
        }

        // Role tier map for determining uplink/downlink direction
        const roleTier: Record<string, number> = {
            'super-spine': 0, spine: 1, leaf: 2, 'border-leaf': 2,
            tor: 3, access: 3, aggregation: 1, core: 0, gateway: 0, custom: 3,
        }

        // Infer role from label when no explicit role is set
        const inferRole = (node: { role?: string; label: string; type: string }): string => {
            if (node.role && node.role !== 'custom') { return node.role }
            const lbl = node.label.toLowerCase()
            if (lbl.includes('spine'))       { return 'spine' }
            if (lbl.includes('super-spine')) { return 'super-spine' }
            if (lbl.includes('border-leaf') || lbl.includes('borderleaf')) { return 'border-leaf' }
            if (lbl.includes('leaf'))        { return 'leaf' }
            if (lbl.includes('tor'))         { return 'tor' }
            if (lbl.includes('core'))        { return 'core' }
            if (lbl.includes('aggregation') || lbl.includes('agg')) { return 'aggregation' }
            if (lbl.includes('access'))      { return 'access' }
            if (lbl.includes('gateway') || lbl.includes('gw')) { return 'gateway' }
            if (node.type === 'server')      { return 'access' }
            return 'custom'
        }

        // Build port→linked-node-role index
        // portKey = `${nodeId}:${portId}` → role of the node on the other end
        const portPeer = new Map<string, NodeRole>()
        const connectedPorts = new Set<string>()

        for (const link of links) {
            const srcNode = topo.nodes.find(n => n.id === link.sourceNodeId)
            const tgtNode = topo.nodes.find(n => n.id === link.targetNodeId)
            if (!srcNode || !tgtNode) { continue }

            const srcKey = `${srcNode.id}:${link.sourcePortId}`
            const tgtKey = `${tgtNode.id}:${link.targetPortId}`

            portPeer.set(srcKey, inferRole(tgtNode) as NodeRole)
            portPeer.set(tgtKey, inferRole(srcNode) as NodeRole)
            connectedPorts.add(srcKey)
            connectedPorts.add(tgtKey)
        }

        // In ERB (symmetric IRB), spines are pure L3 transit and shouldn't
        // carry tenant VLANs. CRB (asymmetric) puts the gateway on the spines,
        // so they DO need the VLANs. Apply the filter once at the service-
        // profile level so the topology data is correct, instead of relying
        // on the emitter's strip-spine guard at regen time.
        const isCrb = profile.irbMode === 'asymmetric' || topo.irbMode === 'asymmetric'
        const isErbWithOverlay = profile.overlayEnabled && !isCrb

        const nodes = topo.nodes.map(node => {
            const nodeRole = inferRole(node)
            const nodeTier = roleTier[nodeRole] ?? 3

            // Apply VLANs to node — except spines in ERB, which stay L3-only.
            const isSpineInErb = isErbWithOverlay
                && (nodeRole === 'spine' || nodeRole === 'super-spine')
            const nodeVlans = isSpineInErb
                ? (node.vlans ?? [])  // preserve existing (likely empty) — no tenant push
                : ((overwrite || !node.vlans?.length) ? vlans.map(v => ({ ...v })) : node.vlans)

            // Apply port rules
            const ports = node.ports.map(port => {
                const portKey = `${node.id}:${port.id}`
                const isConnected = connectedPorts.has(portKey)
                const peerRole = portPeer.get(portKey)
                const peerTier = peerRole != null ? (roleTier[peerRole] ?? 3) : null

                // L3-routed ports (already carry an IP) are not L2 access/
                // trunk endpoints. A service profile's port rules describe
                // L2 intent — applying any of them on top of an IP'd port
                // creates a dual-state mess that survives edits. Leave
                // every L3-routed port untouched.
                if (port.ipAddress?.trim() || port.ipv6Address?.trim()) {
                    return port
                }

                // Determine this port's scope
                const isUplink = isConnected && peerTier != null && peerTier < nodeTier
                const isDownlink = isConnected && peerTier != null && peerTier > nodeTier
                const isFree = !isConnected

                // Find first matching rule for this port
                let ruleMatched = false
                for (const rule of profile.portRules) {
                    if (!rule.roles.includes(nodeRole as any)) { continue }

                    let scopeMatch = false
                    switch (rule.scope) {
                        case 'uplinks':       scopeMatch = isUplink; break
                        case 'downlinks':     scopeMatch = isDownlink; break
                        case 'all-connected': scopeMatch = isConnected; break
                        case 'free-ports':    scopeMatch = isFree; break
                    }
                    if (!scopeMatch) { continue }

                    ruleMatched = true
                    // Skip if port already configured and not overwriting
                    if (!overwrite && port.vlanMode) { break }

                    // For access rules, preserve the port's existing VLAN
                    // binding when it has one. Templates that ship per-leaf
                    // host VLANs (leaf1→101, leaf2→102, …) would otherwise
                    // get clobbered to whatever single accessVlan the rule
                    // names — leaving each port's description (e.g.
                    // "host net 192.168.102.0/24") pointing at the WRONG
                    // VLAN. The rule's accessVlan only wins when the port
                    // has no prior VLAN to honor.
                    const accessVlanWithPreserve = rule.vlanMode === 'access'
                        ? (port.vlan ?? rule.accessVlan)
                        : port.vlan

                    return {
                        ...port,
                        vlanMode: rule.vlanMode as 'access' | 'trunk',
                        vlan: accessVlanWithPreserve,
                        trunkNativeVlan: rule.vlanMode === 'trunk' ? rule.trunkNativeVlan : port.trunkNativeVlan,
                        trunkAllowedVlans: rule.vlanMode === 'trunk' ? rule.trunkAllowedVlans : port.trunkAllowedVlans,
                    }
                }

                // Fallback when no profile rule matched. The old version
                // promoted EVERY connected port to trunk-all, which silently
                // turned a leaf's downlink to a host (access vlan X) into
                // a trunk — wrong, hosts don't speak trunk.
                //
                // New rule: only fallback-trunk an uplink (peer is a higher-
                // tier node like a spine). For downlinks to edge devices
                // (hosts, servers, ToRs below us), preserve the existing
                // port config so the access-vlan binding survives.
                if (!ruleMatched && (overwrite || !port.vlanMode)) {
                    if (isUplink) {
                        return { ...port, vlanMode: 'trunk' as const, trunkNativeVlan: 999, trunkAllowedVlans: 'all' }
                    } else if (isFree && vlans.length) {
                        // Only assign access mode on edge/leaf roles — spines and core should leave free ports unconfigured
                        const edgeRoles = ['leaf', 'border-leaf', 'tor', 'access', 'custom']
                        if (edgeRoles.includes(nodeRole)) {
                            return { ...port, vlanMode: 'access' as const, vlan: vlans[0].id }
                        }
                    }
                    // isDownlink (or other) → leave the port alone. The
                    // template / earlier config decided what to bind here;
                    // a service profile that doesn't have a leaf+downlinks
                    // rule shouldn't be silently overwriting that choice.
                }

                return port
            })

            return { ...node, vlans: nodeVlans, ports }
        })

        this._patch({ nodes })

        // Always regenerate configs after applying a service profile — VLANs and port modes changed
        this._regenerateConfigs(true)
    }

    /** Regenerate vendor startup configs for all nodes that have a vendor set.
     *  Called internally after template load / builder build / service profile apply,
     *  and can be called externally when BGP-relevant fields (ASN, role) change. */
    regenerateConfigs (force = false): void { this._regenerateConfigs(force) }

    /** Set the topology-wide Day-0 staging defaults (NTP/SNMP/LLDP/etc).
     *  Per-node overrides go on individual nodes via updateNodeConfig. */
    setStaging (staging: any /* DeviceStagingConfig */): void {
        this._patch({ staging })
        this._regenerateConfigs(true)
    }

    private _regenerateConfigs (force = false): void {
        const topo = this.topology
        const nodeMap = new Map(topo.nodes.map(n => [n.id, n]))

        // Infer role from label when no explicit role is set
        const inferRole = (node: { role?: string; label: string; type: string }): string => {
            if (node.role && node.role !== 'custom') { return node.role }
            const lbl = node.label.toLowerCase()
            if (lbl.includes('super-spine')) { return 'super-spine' }
            if (lbl.includes('spine'))       { return 'spine' }
            if (lbl.includes('border-leaf') || lbl.includes('borderleaf')) { return 'border-leaf' }
            if (lbl.includes('leaf'))        { return 'leaf' }
            if (lbl.includes('tor'))         { return 'tor' }
            if (lbl.includes('core'))        { return 'core' }
            if (lbl.includes('access'))      { return 'access' }
            return 'custom'
        }

        // ── Pre-compute per-node BGP neighbor list from links ──
        const bgpNeighborMap = new Map<string, BgpNeighbor[]>()

        // RR mode is keyed off the OVERLAY protocol when set (dual-AS pattern),
        // falling back to the underlay protocol for single-AS deployments where
        // overlay = underlay. Operators who pick overlayProtocol='ibgp-rr' on
        // top of an eBGP underlay get spine-as-RR for EVPN signaling.
        const isIbgpRr = topo.overlayProtocol === 'ibgp-rr'
            || (!topo.overlayProtocol && topo.underlayProtocol === 'ibgp-rr')
        // Fullmesh mode — same dual-AS pattern detection, separate flag so
        // we can switch peering to loopback AND fullmesh-expand the
        // neighbor list to cover node pairs without a direct link.
        const isIbgpFullmesh = topo.overlayProtocol === 'ibgp-fullmesh'
            || (!topo.overlayProtocol && topo.underlayProtocol === 'ibgp-fullmesh')

        for (const link of topo.links) {
            const srcNode = nodeMap.get(link.sourceNodeId)
            const tgtNode = nodeMap.get(link.targetNodeId)
            if (!srcNode || !tgtNode) { continue }

            const srcPort = srcNode.ports.find(p => p.id === link.sourcePortId)
            const tgtPort = tgtNode.ports.find(p => p.id === link.targetPortId)
            if (!srcPort?.ipAddress || !tgtPort?.ipAddress) { continue }

            const srcIp = srcPort.ipAddress.split('/')[0]
            const tgtIp = tgtPort.ipAddress.split('/')[0]

            if (srcNode.asn != null && tgtNode.asn != null) {
                // For iBGP (same ASN in ibgp-rr / ibgp-fullmesh mode): peer on
                // loopback IPs so the session survives a single-link failure.
                // Never fall back to mgmtIp — it may be a hostname or OOB address.
                const sameAsn = srcNode.asn === tgtNode.asn
                const useLoopback = (isIbgpRr || isIbgpFullmesh) && sameAsn
                const srcLoopback = srcNode.loopbackIp?.split('/')[0]
                const tgtLoopback = tgtNode.loopbackIp?.split('/')[0]

                const neighborIpForSrc = useLoopback && tgtLoopback ? tgtLoopback : tgtIp
                const neighborIpForTgt = useLoopback && srcLoopback ? srcLoopback : srcIp

                if (!bgpNeighborMap.has(srcNode.id)) { bgpNeighborMap.set(srcNode.id, []) }
                const srcList = bgpNeighborMap.get(srcNode.id)!
                // Deduplicate iBGP neighbors (multiple links to same loopback)
                if (!srcList.some(nb => nb.ip === neighborIpForSrc)) {
                    srcList.push({
                        ip: neighborIpForSrc, peerAsn: tgtNode.asn,
                        portLabel: srcPort.label, peerHostname: tgtNode.label,
                    })
                }

                if (!bgpNeighborMap.has(tgtNode.id)) { bgpNeighborMap.set(tgtNode.id, []) }
                const tgtList = bgpNeighborMap.get(tgtNode.id)!
                if (!tgtList.some(nb => nb.ip === neighborIpForTgt)) {
                    tgtList.push({
                        ip: neighborIpForTgt, peerAsn: srcNode.asn,
                        portLabel: tgtPort.label, peerHostname: srcNode.label,
                    })
                }
            }
        }

        // ── iBGP fullmesh expansion ──────────────────────────────────────
        // The link-driven loop above only creates BGP neighbors for nodes
        // with a DIRECT link between them. iBGP fullmesh requires every
        // routing node to peer with every other — even pairs without a
        // direct link (transit via the rest of the underlay). Walk the
        // routing-node set and add loopback peerings for any pair missing
        // a same-AS entry. Pairs that already peered via the link loop
        // get their link-IP entry upgraded to a loopback entry — losing
        // the link-IP / port-label, but gaining link-failure resilience.
        if (isIbgpFullmesh) {
            const nonRoutingTypes = new Set(['server', 'pc', 'host'])
            const wantLeafOnly = topo.ibgpScope === 'leaf-only'
            const meshNodes = topo.nodes.filter(n => {
                if (nonRoutingTypes.has(n.type)) { return false }
                if (n.asn == null || !n.loopbackIp) { return false }
                if (!wantLeafOnly) { return true }
                const r = inferRole(n)
                return r === 'leaf' || r === 'border-leaf' || r === 'tor'
            })
            for (const a of meshNodes) {
                if (!bgpNeighborMap.has(a.id)) { bgpNeighborMap.set(a.id, []) }
                const list = bgpNeighborMap.get(a.id)!
                for (const b of meshNodes) {
                    if (a.id === b.id || a.asn !== b.asn) { continue }
                    const bLoop = b.loopbackIp!.split('/')[0]
                    // Dedup by peer hostname so a link-IP entry from the
                    // earlier pass is replaced (not duplicated) with the
                    // loopback entry — keeping one session per neighbor.
                    const existingIdx = list.findIndex(nb => nb.peerHostname === b.label)
                    const entry = {
                        ip: bLoop, peerAsn: b.asn!,
                        portLabel: '', peerHostname: b.label,
                    }
                    if (existingIdx >= 0) { list[existingIdx] = entry }
                    else { list.push(entry) }
                }
            }
        }

        // ── iBGP-RR auto-promote RR when no spine is inferred ───────────
        // \`isRouteReflector\` on the per-node ctx below is gated on
        // \`isSpineRole\` — i.e. the operator must label one of the nodes
        // as a spine for it to actually reflect. In proper spine-leaf
        // topologies that lands correctly, but for generic-labeled
        // topologies (e.g. "Switch-1/-2/-3") nothing is inferred as a
        // spine and isRouteReflector ends up false EVERYWHERE — leaving
        // a silently-non-functioning iBGP-RR fabric where Switch-1 has
        // iBGP peers but doesn't reflect routes between Switch-2 and
        // Switch-3.
        //
        // Auto-promote the highest-degree routing node (most direct
        // links — the natural hub) as the RR when no inferred spine
        // exists, so the operator's "Set Protocol → iBGP-RR" choice
        // produces a working config without forcing them to rename
        // nodes or hand-set node.role.
        const promotedRrIds = new Set<string>()
        if (isIbgpRr) {
            const hasInferredSpine = topo.nodes.some(n => {
                const r = inferRole(n)
                return r === 'spine' || r === 'super-spine'
            })
            if (!hasInferredSpine) {
                const linkDegree = new Map<string, number>()
                for (const link of topo.links) {
                    linkDegree.set(link.sourceNodeId, (linkDegree.get(link.sourceNodeId) ?? 0) + 1)
                    linkDegree.set(link.targetNodeId, (linkDegree.get(link.targetNodeId) ?? 0) + 1)
                }
                const nonRouting = new Set(['server', 'pc', 'host'])
                let maxDeg = -1
                let rrId: string | undefined
                for (const n of topo.nodes) {
                    if (n.asn == null || !n.loopbackIp) { continue }
                    if (nonRouting.has(n.type)) { continue }
                    const d = linkDegree.get(n.id) ?? 0
                    if (d > maxDeg) { maxDeg = d; rrId = n.id }
                }
                if (rrId) { promotedRrIds.add(rrId) }
            }
        }

        // ── Pre-compute overlay neighbor lists (loopback IPs by role) ──
        // Each loopback is paired with its effective overlay AS so we can
        // filter cross-AS neighbors at emit time. Without this filter,
        // a per-DC overlayAsn template (e.g. 2-domain T5 stitching, DC-A
        // = 65001 / DC-B = 65002) emits cross-domain iBGP peers that
        // can't form (peer AS mismatch). The effective overlay AS is
        // `overlayAsn ?? asn` so single-AS topologies (every node either
        // bare or sharing one overlayAsn) keep their existing behaviour.
        type LoopWithAs = { ip: string; overlayAs: number }
        const spineLoopbacksAll: LoopWithAs[] = []
        const leafLoopbacksAll: LoopWithAs[] = []
        // Role-agnostic list — every routing node with a loopback. Used
        // when overlay protocol is fullmesh on a topology where no node
        // is classified as spine/leaf (e.g. generic "Switch-N" labels),
        // so the OVERLAY iBGP group still gets a populated neighbor list.
        const allRoutingLoopbacksAll: LoopWithAs[] = []
        const nonRoutingTypes = new Set(['server', 'pc', 'host'])
        // Precompute: which node indices are iGWs (in any VRF's
        // interconnectNodes). Templates that use border-leaf as their
        // iGW role (e.g. sample-deployment) still need those nodes
        // treated as spine/RRs for the intra-DC OVERLAY iBGP — otherwise
        // leaves get \`overlayNeighbors = []\` because no node has
        // spine/super-spine role.
        const iGwIndices = new Set<number>()
        const vrfsForIgw = (topo as any).vrfs as any[] | undefined
        if (vrfsForIgw?.length) {
            for (const v of vrfsForIgw) {
                for (const idx of (v.interconnectNodes ?? [])) {
                    iGwIndices.add(idx)
                }
            }
        }
        for (const [i, node] of topo.nodes.entries()) {
            const loopIp = node.loopbackIp?.split('/')[0]
            if (!loopIp || node.asn == null) { continue }
            const overlayAs = node.overlayAsn ?? node.asn
            const r = inferRole(node)
            if (r === 'spine' || r === 'super-spine') {
                spineLoopbacksAll.push({ ip: loopIp, overlayAs })
            } else if (iGwIndices.has(i)) {
                // Border-leaf-as-iGW / any iGW: acts as RR for the DC's
                // leaves. Promote to the spine list so leaves peer with
                // it; skip the leaf list to avoid a spurious self-peer
                // when another iGW looks for leaf neighbors.
                spineLoopbacksAll.push({ ip: loopIp, overlayAs })
            } else if (r === 'leaf' || r === 'border-leaf' || r === 'tor') {
                leafLoopbacksAll.push({ ip: loopIp, overlayAs })
            }
            if (!nonRoutingTypes.has(node.type)) {
                allRoutingLoopbacksAll.push({ ip: loopIp, overlayAs })
            }
        }
        // Back-compat plain lists for legacy callers that don't filter by AS.
        const spineLoopbacks: string[] = spineLoopbacksAll.map(e => e.ip)
        const leafLoopbacks: string[] = leafLoopbacksAll.map(e => e.ip)

        // ── Pre-compute per-node OSPF interface list from links ──
        // GATED on actual OSPF underlay choice. Stale node.ospfArea from a
        // previous apply (or buggy set in a sibling protocol path) used to
        // leak interfaces into ospfInterfaceMap regardless of whether OSPF
        // was the chosen underlay, producing emit-both-protocols configs.
        const ospfInterfaceMap = new Map<string, OspfInterface[]>()
        const ospfUnderlayChosen = topo.underlayProtocol === 'ospf' || topo.underlayProtocol === 'ospfv3'

        for (const link of topo.links) {
            if (!ospfUnderlayChosen) { continue }
            const srcNode = nodeMap.get(link.sourceNodeId)
            const tgtNode = nodeMap.get(link.targetNodeId)
            if (!srcNode || !tgtNode) { continue }
            if (srcNode.ospfArea == null && tgtNode.ospfArea == null) { continue }

            const srcPort = srcNode.ports.find(p => p.id === link.sourcePortId)
            const tgtPort = tgtNode.ports.find(p => p.id === link.targetPortId)
            if (!srcPort?.ipAddress || !tgtPort?.ipAddress) { continue }

            // Link area: when crossing areas, use the non-zero area (ABR scenario)
            const srcArea = srcNode.ospfArea ?? 0
            const tgtArea = tgtNode.ospfArea ?? 0
            const linkArea = srcArea === tgtArea ? srcArea : Math.max(srcArea, tgtArea)

            if (!ospfInterfaceMap.has(srcNode.id)) { ospfInterfaceMap.set(srcNode.id, []) }
            ospfInterfaceMap.get(srcNode.id)!.push({ portLabel: srcPort.label, area: linkArea })
            if (!ospfInterfaceMap.has(tgtNode.id)) { ospfInterfaceMap.set(tgtNode.id, []) }
            ospfInterfaceMap.get(tgtNode.id)!.push({ portLabel: tgtPort.label, area: linkArea })
        }

        // ── Pre-compute per-node IS-IS interface list from links ──
        const isisInterfaceMap = new Map<string, IsisInterface[]>()

        for (const link of topo.links) {
            const srcNode = nodeMap.get(link.sourceNodeId)
            const tgtNode = nodeMap.get(link.targetNodeId)
            if (!srcNode || !tgtNode) { continue }
            if (srcNode.isisLevel == null && tgtNode.isisLevel == null) { continue }

            const srcPort = srcNode.ports.find(p => p.id === link.sourcePortId)
            const tgtPort = tgtNode.ports.find(p => p.id === link.targetPortId)
            if (!srcPort?.ipAddress || !tgtPort?.ipAddress) { continue }

            // Interface level matches the node's IS-IS level
            const srcLevel = srcNode.isisLevel ?? 2
            const tgtLevel = tgtNode.isisLevel ?? 2

            if (!isisInterfaceMap.has(srcNode.id)) { isisInterfaceMap.set(srcNode.id, []) }
            isisInterfaceMap.get(srcNode.id)!.push({ portLabel: srcPort.label, level: srcLevel as 1 | 2 | 12 })
            if (!isisInterfaceMap.has(tgtNode.id)) { isisInterfaceMap.set(tgtNode.id, []) }
            isisInterfaceMap.get(tgtNode.id)!.push({ portLabel: tgtPort.label, level: tgtLevel as 1 | 2 | 12 })
        }

        // ── Read topology-level routing hints ──
        const topoUnderlay = topo.underlayProtocol               // explicit if set by builder/template
        const topoOverlay = topo.overlayEnabled === true
        const vniBase = topo.vniBase ?? 10000

        const nodes = topo.nodes.map((n, nodeIdx) => {
            if (!n.vendor) { return n }

            const loopIp = n.loopbackIp?.split('/')[0] ?? ''
            const hasAsn = n.asn != null
            const hasVlans = (n.vlans?.length ?? 0) > 0

            // Determine underlay protocol: prefer topology-level hint, fall back to eBGP when ASN present
            const underlay = topoUnderlay ?? (hasAsn ? 'ebgp' : undefined)

            // Determine overlay: require explicit topology-level flag + ASN
            // Spines are EVPN RRs even without VLANs; leaves need VLANs for VNI mappings
            const nodeRole = inferRole(n)
            const isSpineRole = nodeRole === 'spine' || nodeRole === 'super-spine'
            const isLeafRole = nodeRole === 'leaf' || nodeRole === 'border-leaf' || nodeRole === 'tor'
            // Generic-labeled nodes that got an explicit overlay-AS or
            // run on a topology with an explicit overlay protocol also
            // count as having overlay intent — the operator went through
            // Set Protocol → Apply as overlay and expects the OVERLAY
            // BGP group to materialize even before adding VLANs.
            const hasOverlayIntent = n.overlayAsn != null || !!topo.overlayProtocol
            const overlay = topoOverlay && hasAsn
                ? (isSpineRole || hasVlans || hasOverlayIntent)
                : false

            // ERB (symmetric): spines are L3-only RRs — no VLANs, no VNI
            // CRB (asymmetric): spines are centralized gateways — need VLANs for IRB
            const isCrb = topo.irbMode === 'asymmetric'
            const stripSpineVlans = isSpineRole && topoOverlay && !isCrb
            const nodeVlansRaw = stripSpineVlans ? [] : (n.vlans ?? [])

            // Filter VLANs to those THIS NODE actually serves via its ports.
            // node.vlans tracks the fabric's full tenant VLAN set (so a
            // service profile can broadcast the template), but each leaf
            // should only emit MAC-VRF / IRB stanzas for VLANs it actually
            // carries. Without this, every leaf emits extended-vni-list for
            // every tenant VLAN and creates an anycast IRB for every tenant
            // subnet — leaks state, fills the LFIB, and confuses the
            // operator when they see a leaf claim IRB ownership of a subnet
            // it has zero ports on.
            //
            // Spines in CRB mode keep their full node.vlans because they
            // host the gateways — no per-port binding to anchor on.
            const isAccessHostingNode = !isSpineRole
            let nodeVlans = nodeVlansRaw
            // Compute the set of VLANs this node is a member of via a
            // VrfDefinition. These are "tenant-declared" VLANs — the
            // operator explicitly bound them to the node via a VRF, so
            // they should survive the port-usage filter even before a
            // port trunks them. Without this, an addT5Tenant / template-
            // declared tenant with no port assignment yet gets dropped
            // from ctx.vlans → no IRB declaration, no MAC-VRF vlan
            // entry, and Tenant-X's \`interface irb.<N>\` binding
            // silently fails to emit.
            const vrfDeclaredVlans = new Set<number>()
            const topoVrfs = (topo as any).vrfs as any[] | undefined
            if (topoVrfs?.length) {
                for (const v of topoVrfs) {
                    if (!v.memberNodes?.includes(nodeIdx)) { continue }
                    for (const vlanId of (v.vlans ?? [])) {
                        vrfDeclaredVlans.add(vlanId)
                    }
                }
            }

            if (isAccessHostingNode && nodeVlansRaw.length && n.ports?.length) {
                const usedVlanIds = new Set<number>()
                for (const port of n.ports) {
                    if (port.vlanMode === 'access' && port.vlan != null) {
                        usedVlanIds.add(port.vlan)
                    } else if (port.vlanMode === 'trunk') {
                        if (port.trunkNativeVlan != null) {
                            usedVlanIds.add(port.trunkNativeVlan)
                        }
                        const allowed = port.trunkAllowedVlans?.trim()
                        if (allowed && allowed.toLowerCase() !== 'all') {
                            try {
                                for (const id of parseVlanList(allowed)) {
                                    usedVlanIds.add(id)
                                }
                            } catch { /* ignore malformed lists */ }
                        } else if (allowed?.toLowerCase() === 'all') {
                            // Trunk-all uplink: this port carries every VLAN
                            // the fabric defines — preserve the full set.
                            for (const v of nodeVlansRaw) { usedVlanIds.add(v.id) }
                        }
                    }
                }
                if (usedVlanIds.size > 0) {
                    // Union with vrfDeclaredVlans so template-declared
                    // tenants survive even before their VLAN gets added
                    // to a port trunk.
                    nodeVlans = nodeVlansRaw.filter(v => usedVlanIds.has(v.id) || vrfDeclaredVlans.has(v.id))
                }
                // If no port uses any VLAN (no access/trunk bindings yet),
                // fall through with the raw list — the node may still be in
                // the middle of being wired up, and emitting nothing would
                // hide a useful "this fabric has these VLANs" reference.
            }

            const ctx: VendorConfigContext = {
                nodeType: n.type,
                hostname: n.label,
                mgmtIp: n.mgmtIp ?? '',
                loopbackIp: n.loopbackIp ?? '',
                loopbackIpv6: n.loopbackIpv6 ?? '',
                loopbackIpSecondary: n.loopbackIpSecondary,
                sshUsername: '',
                model: n.model ?? '',
                switchFamily: (n.switchFamily ?? '') as SwitchFamily | '',
                vlans: nodeVlans,
                // Pass n.ports through so the MAC-VRF emit can bind
                // host-facing ethernet-switching ports INTO the MAC-VRF
                // routing-instance.
                ports: n.ports,

                // BGP underlay context
                asn: n.asn,
                overlayAsn: n.overlayAsn,
                routerId: loopIp || undefined,
                bgpNeighbors: bgpNeighborMap.get(n.id) ?? [],
                underlayProtocol: underlay,
                // Role-based for proper spine-leaf topologies; falls back to
                // the auto-promoted hub node for generic-labeled topologies
                // (see promotedRrIds derivation above).
                isRouteReflector: isIbgpRr && (isSpineRole || promotedRrIds.has(n.id)),

                // EVPN-VXLAN overlay context
                overlayEnabled: overlay,
                // Overlay neighbor list depends on iBGP scope:
                //   • all / RR / eBGP-overlay (default): leaves peer with
                //     spines, spines peer with leaves — the classic
                //     hub-and-spoke EVPN signaling pattern.
                //   • leaf-only (ibgp-fullmesh subset): leaves peer DIRECTLY
                //     with every other leaf over loopbacks via multihop BGP.
                //     Spines stay as pure IP transit with no EVPN config —
                //     overlayNeighbors=[] so the emitter skips the OVERLAY
                //     BGP group entirely on spines.
                // Leaf-only intent is keyed off ibgpScope alone — operator
                // wants leaves talking directly regardless of whether the
                // underlay is iBGP or eBGP. The old gate required
                // underlay === 'ibgp-fullmesh' which silently broke dual-AS
                // (eBGP underlay + iBGP overlay): leaves fell back to the
                // else branch and peered with the spine instead.
                overlayNeighbors: (() => {
                    // Filter neighbors so a node only peers with overlay
                    // entries that share its effective overlay AS. Drops
                    // cross-AS iBGP peers that wouldn't form anyway —
                    // e.g. the 2-domain T5 stitching template's per-DC
                    // overlayAsn (65001 / 65002). Cross-domain T5 flows
                    // via the dci-overlay eBGP-multihop group, NOT this
                    // OVERLAY iBGP group.
                    const myOverlayAs = n.overlayAsn ?? n.asn
                    const sameAs = (e: LoopWithAs) => e.overlayAs === myOverlayAs
                    // iBGP-fullmesh overlay: every routing node peers with
                    // every other routing node's loopback regardless of
                    // role. Uses the role-agnostic list so generic-labeled
                    // topologies (no inferred spine/leaf) still get a
                    // populated OVERLAY group.
                    const isFullmeshOverlay = topo.overlayProtocol === 'ibgp-fullmesh'
                        || (!topo.overlayProtocol && topo.underlayProtocol === 'ibgp-fullmesh')
                    if (isFullmeshOverlay) {
                        if (topo.ibgpScope === 'leaf-only') {
                            // leaf-only meshes only role-classified leaves.
                            return isLeafRole
                                ? leafLoopbacksAll.filter(e => e.ip !== loopIp && sameAs(e)).map(e => e.ip)
                                : []
                        }
                        return allRoutingLoopbacksAll
                            .filter(e => e.ip !== loopIp && sameAs(e))
                            .map(e => e.ip)
                    }
                    if (topo.ibgpScope === 'leaf-only') {
                        return isLeafRole
                            ? leafLoopbacksAll.filter(e => e.ip !== loopIp && sameAs(e)).map(e => e.ip)
                            : []
                    }
                    // Border-leaf-as-iGW acts as an RR: peer with leaves
                    // in its DC (plus other iGWs for RR-mesh redundancy),
                    // NOT with the spineLoopbacksAll list (which is where
                    // it lives). \`isLeafRole\` alone would push it into
                    // the leaf branch → peer with spines → self-peer.
                    if (iGwIndices.has(nodeIdx)) {
                        const peers = leafLoopbacksAll
                            .concat(spineLoopbacksAll.filter(e => e.ip !== loopIp))
                            .filter(sameAs)
                            .map(e => e.ip)
                        return peers
                    }
                    return isLeafRole
                        ? spineLoopbacksAll.filter(sameAs).map(e => e.ip)
                        : leafLoopbacksAll.filter(sameAs).map(e => e.ip)
                })(),
                // Spines are EVPN RRs — no VTEP/VNI; only leafs get VNI mappings
                // ERB: spines are pure RRs (no VNI, no VTEP); CRB: spines are centralized gateways (need VNI + VTEP)
                // vlanId >= 100 filter avoids emitting IRBs for infra
                // VLANs (MGMT, native, underlay-P2P), BUT low-numbered
                // tenant VLANs declared via a VrfDefinition are exempt —
                // the customer sample-deployment template uses VLAN 1-4
                // as tenants (matching their sample doc verbatim), and
                // filtering them here silently dropped every IRB
                // declaration + MAC-VRF vlan entry on the leaves.
                vniMappings: (isSpineRole && !isCrb)
                    ? []
                    : (nodeVlans)
                        .filter(v => (v.id >= 100 || vrfDeclaredVlans.has(v.id)) && v.id < 4000)
                        .map(v => ({ vlanId: v.id, vni: vniBase + v.id, vlanName: v.name })),
                vtepSourceIp: (isSpineRole && !isCrb) ? undefined : (loopIp || undefined),
                nodeRole: nodeRole as any,
                // irbEnabled: explicit `true` wins. When undefined AND this is
                // a modern EVPN-VXLAN fabric (overlay + MAC-VRF), default to
                // true — that's the canonical ERB shape and the only way to
                // get a usable L3 gateway. Legacy templates that pre-date the
                // explicit irbEnabled field stayed L2-only otherwise. Explicit
                // `false` still wins so pure-L2 fabrics opt out cleanly.
                irbEnabled: topo.irbEnabled === true
                    || (topoOverlay && topo.macVrfEnabled === true && topo.irbEnabled === undefined),
                irbGatewayBase: topo.irbGatewayBase,
                // Default irbMode to symmetric (ERB) for the same reason as
                // irbEnabled above — pre-irbMode templates with MAC-VRF should
                // default to the canonical ERB shape.
                irbMode: topo.irbMode
                    ?? (topoOverlay && topo.macVrfEnabled === true ? 'symmetric' : undefined),
                oismEnabled: topo.oismEnabled === true,
                macVrfEnabled: topo.macVrfEnabled === true,
                macVrfServiceType: topo.macVrfServiceType,
                igmpSnoopingEnabled: (topo as any).igmpSnoopingEnabled,
                dhcpRelayServers: (topo as any).dhcpRelayServers,
                telemetryEnabled: n.telemetryEnabled ?? topo.telemetryEnabled === true,
                telemetryConfig: topo.telemetryConfig,

                // OSPF underlay context
                ospfInterfaces: ospfInterfaceMap.get(n.id) ?? [],
                ospfArea: n.ospfArea,

                // SR-MPLS / SRv6 / MPLS-LDP context
                nodeSid: n.nodeSid,
                srgbStart: n.srgbStart,
                srgbEnd: n.srgbEnd,
                srv6Locator: n.srv6Locator,
                mplsLdp: n.mplsLdp,
                // MPLS interfaces: from IS-IS or OSPF interface maps (for SR-MPLS)
                mplsInterfaces: (isisInterfaceMap.get(n.id) ?? ospfInterfaceMap.get(n.id) ?? []).map((i: any) => i.portLabel),

                // IS-IS underlay context
                isisInterfaces: isisInterfaceMap.get(n.id) ?? [],
                isisLevel: n.isisLevel as 1 | 2 | 12 | undefined,
                isisNet: (n.isisLevel != null && loopIp)
                    ? (() => {
                        const parts = loopIp.split('.').map(Number)
                        if (parts.length !== 4 || parts.some(p => !Number.isFinite(p))) { return undefined }
                        const padded = parts.map(p => String(p).padStart(3, '0')).join('')
                        return `49.0001.${padded.slice(0, 4)}.${padded.slice(4, 8)}.${padded.slice(8, 12)}.00`
                    })()
                    : undefined,

                // ── EVPN T5↔T5 stitching (RLI 52387) ─────────────────────
                // Pass the node's array index + the topology-level vrfs[] so
                // the Junos emitter can lower ip-vrf + interconnect stanzas.
                // The emitter filters vrfs by `memberNodes.includes(nodeIndex)`,
                // so unaffected nodes get no extra config.
                nodeIndex: nodeIdx,
                vrfs: (topo as any).vrfs,
                policies: (topo as any).policies,
                esiLags: (topo as any).esiLags,
                // dci-overlay neighbors: cross-domain iGW peers for eBGP
                // multihop EVPN signaling. Populated only on iGW nodes (nodes
                // listed in any VRF's interconnectNodes). Pairs this iGW with
                // iGWs in OTHER domains (different VRF.domainId) so each side
                // can re-originate T5 NLRI across the DCI backbone.
                dciOverlayNeighbors: this._computeDciOverlayNeighbors(nodeIdx, topo),
            }

            // Skip regeneration for nodes with pulled/manual configs unless forced by explicit user action
            if (!force && (n.configSource === 'pulled' || n.configSource === 'manual')) {
                return n
            }
            // Render Day-0 staging block (NTP/SNMP/LLDP/syslog/DNS/AAA/banner)
            // — fabric-wide defaults from topology.staging, with per-node
            // overrides from n.staging applied on top. Empty string when no
            // staging is configured, so nodes without staging look identical
            // to before this feature shipped.
            const merged = mergeStaging(topo.staging, (n as any).staging)
            const stagingBlock = renderStagingConfig(n.vendor, merged)
            const fabricBody = buildVendorStartupConfig(n.vendor, n.ports, ctx)
            const startupConfig = stagingBlock
                ? `${stagingBlock}\n${fabricBody}`
                : fabricBody
            return { ...n, startupConfig, configSource: 'generated' as any }
        })
        this._patch({ nodes })
    }

    // ── T5 Stitching — add a new tenant VRF to an existing T5 fabric ───────

    /** Add a new T5 tenant to an existing T5-stitching topology. Idempotent
     *  on the tenant id — re-adding the same id is a no-op. Adds:
     *   • A new VLAN to every leaf node (so the IRB has a bridge)
     *   • A new VrfDefinition with the canonical T5 + interconnect shape,
     *     copying the existing first VRF's iGW / interconnect / domain
     *     conventions so the new tenant fits the existing fabric
     *
     *  Operator picks:
     *   • Tenant name (e.g. "Tenant-E")
     *   • VLAN id (e.g. 105)
     *   • VNI (e.g. 70105) — interconnect VNI = vni + 10000 by convention
     *
     *  Routing options derive from the first VRF — same domain-ids, same
     *  policy. If no T5 VRF exists yet, this method is a no-op + returns
     *  false (the operator should load a T5 template first).
     */
    addT5Tenant (params: {
        tenantId?: string
        tenantName: string
        vlanId: number
        routingVni: number
        vrfTargetDcSide?: string         // default: target:<asn>:<200000+vlanId> derived from first VRF
        vrfTargetInterco?: string        // default: target:<vlanId*111>:<vlanId*111>
    }): boolean {
        const topo = this.topology
        const vrfs = (topo as any).vrfs as any[] | undefined
        if (!vrfs?.length) { return false }

        const id = params.tenantId
            || `t5-${params.tenantName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        if (vrfs.some(v => v.id === id || v.name === params.tenantName)) {
            return false   // idempotent — already exists
        }

        // Reference VRF to copy iGW / interconnect conventions from.
        const ref = vrfs[0]
        const refIdx = vrfs.length      // index used for RD pair (1,3,5,...)
        const newVrf: any = {
            id,
            name: params.tenantName,
            instanceType: 'vrf',
            routingVni: params.routingVni,
            routeDistinguisher: `<loopback>:${refIdx * 2 + 1}`,
            vrfTarget: params.vrfTargetDcSide
                ?? `target:65101:${200000 + params.vlanId}`,
            domainId: ref.domainId,
            memberNodes: [...ref.memberNodes],
            interconnectNodes: ref.interconnectNodes ? [...ref.interconnectNodes] : undefined,
            vlans: [params.vlanId],
            exportPolicy: ref.exportPolicy,
            // Inherit the reference VRF's importPolicy (t5-import in
            // sample-deployment) so the loop-prevention pair stays
            // matched on the new tenant — same as we already do for
            // exportPolicy above.
            importPolicy: (ref as any).importPolicy,
            interconnect: ref.interconnect ? {
                routingVni: params.routingVni + 10000,
                // Default interco RT derives the AS-side from the reference
                // VRF's interconnect vrf-target and differentiates by VLAN:
                //   ref.interconnect.vrfTarget = 'target:200:200'
                //   new tenant (VLAN 105)      → 'target:200:105'
                // Matches the sample-doc convention where the AS-side stays
                // constant across tenants (shared DCI backbone) and the
                // second field encodes tenant identity. The old default
                // (\`target:vlanId*111:vlanId*111\`) had no meaningful
                // convention behind the multiplier and produced values
                // like target:11655:11655 for VLAN 105.
                vrfTarget: params.vrfTargetInterco ?? (() => {
                    const refIc = ref.interconnect?.vrfTarget ?? 'target:200:200'
                    const match = refIc.match(/^target:(\d+):\d+$/)
                    const asSide = match ? match[1] : '200'
                    return `target:${asSide}:${params.vlanId}`
                })(),
                routeDistinguisher: `<loopback1>:${refIdx * 2 + 2}`,
                domainId: ref.interconnect.domainId,
            } : undefined,
            description: `${params.tenantName} — auto-added tenant (VNI ${params.routingVni}, VLAN ${params.vlanId}).`,
        }

        // Cross-domain mirror: if the reference VRF is linked to a
        // paired-domain VRF via \`interconnect.mapsToVrfId\`, this is a
        // multi-domain T5 stitching topology and the tenant needs a
        // symmetric entry in the paired VRF too. Otherwise DC2 would
        // never advertise the tenant subnet and cross-DC reachability
        // silently doesn't work. Uses the paired VRF as its own
        // reference so the mirror inherits DC2's per-domain
        // conventions (its own vrfTarget AS-side, domainId,
        // interconnect fields), then links the two new tenants
        // together via mapsToVrfId.
        const newVrfs: any[] = [newVrf]
        const pairedRefId = ref.interconnect?.mapsToVrfId
        const pairedRef = pairedRefId ? vrfs.find(v => v.id === pairedRefId) : undefined
        if (pairedRef) {
            const mirrorId = `${id}-mirror`
            const mirrorIdx = vrfs.length + 1
            const mirrorRefIc = pairedRef.interconnect?.vrfTarget ?? 'target:200:200'
            const mirrorMatch = mirrorRefIc.match(/^target:(\d+):\d+$/)
            const mirrorAsSide = mirrorMatch ? mirrorMatch[1] : '200'
            const mirror: any = {
                id: mirrorId,
                name: params.tenantName,
                instanceType: 'vrf',
                routingVni: params.routingVni,
                routeDistinguisher: `<loopback>:${mirrorIdx * 2 + 1}`,
                // Mirror's DC-side vrfTarget derives from paired ref's AS
                // (e.g. DC2's target:300:X uses AS=300, distinct from
                // DC1's AS=100). Ensures the two domains stay isolated
                // at the BGP RT level.
                vrfTarget: (() => {
                    const pairedTgt = pairedRef.vrfTarget ?? 'target:200:200'
                    const m = pairedTgt.match(/^target:(\d+):\d+$/)
                    const asS = m ? m[1] : '200'
                    return `target:${asS}:${200000 + params.vlanId}`
                })(),
                domainId: pairedRef.domainId,
                memberNodes: [...pairedRef.memberNodes],
                interconnectNodes: pairedRef.interconnectNodes ? [...pairedRef.interconnectNodes] : undefined,
                vlans: [params.vlanId],
                exportPolicy: pairedRef.exportPolicy,
                importPolicy: (pairedRef as any).importPolicy,
                interconnect: pairedRef.interconnect ? {
                    routingVni: params.routingVni + 10000,
                    // Both sides of a stitching pair share the SAME
                    // interco RT (that's what makes them peer via BGP
                    // on the DCI). Use the same computed value the
                    // primary side used above.
                    vrfTarget: `target:${mirrorAsSide}:${params.vlanId}`,
                    routeDistinguisher: `<loopback1>:${mirrorIdx * 2 + 2}`,
                    domainId: pairedRef.interconnect.domainId,
                    mapsToVrfId: id, // link back to the primary tenant
                } : undefined,
                description: `${params.tenantName} — auto-added tenant mirror (paired with ${id}).`,
            }
            // Link the primary tenant to the mirror as well so both
            // sides know about the pairing.
            newVrf.interconnect = { ...newVrf.interconnect, mapsToVrfId: mirrorId }
            newVrfs.push(mirror)
        }

        // Add the tenant VLAN to every leaf node that already hosts other tenants.
        // We identify "tenant-carrying" leaves as memberNodes minus the iGW
        // (interconnect) nodes — leaves are the difference. Union across
        // BOTH new VRFs so a cross-domain mirror updates leaves in each
        // domain in one shot.
        const leafIndexSet = new Set<number>()
        for (const v of newVrfs) {
            const igwSet = new Set(v.interconnectNodes ?? [])
            for (const i of (v.memberNodes as number[])) {
                if (!igwSet.has(i)) { leafIndexSet.add(i) }
            }
        }
        const updatedNodes = topo.nodes.map((n, idx) => {
            if (!leafIndexSet.has(idx)) { return n }
            const existingVlans = n.vlans ?? []
            if (existingVlans.some(v => v.id === params.vlanId)) { return n }
            return { ...n, vlans: [...existingVlans, { id: params.vlanId, name: params.tenantName }] }
        })

        this._patch({
            nodes: updatedNodes,
            ...({ vrfs: [...vrfs, ...newVrfs] } as any),
        })
        this._regenerateConfigs(true)
        return true
    }

    /** Add a T2 (Type-2 MAC/IP) tenant — extends every leaf's `node.vlans`
     *  with a new VLAN. The existing MAC-VRF emitter auto-picks it up:
     *  the new VLAN gets `extended-vni-list <vniBase + vlanId>`, a
     *  `vlans v<id>` entry in macvrf-shared-vlan-aware, and an anycast
     *  IRB (`irb.<id>` with `<irbGatewayBase>.<id>.254/24`).
     *
     *  No new VrfDefinition needed — T2 routes flow over the existing
     *  MAC-VRF instance (vlan-aware service-type groups all tenant
     *  VLANs into one mac-vrf), and the per-VLAN L2 VNI distinguishes
     *  them on the wire.
     *
     *  Leaf detection mirrors addT5Tenant: if the topology has T5 VRFs
     *  defined, leaves = (memberNodes of any VRF) − (interconnectNodes).
     *  Otherwise leaves = nodes whose inferred role is leaf/border-leaf/
     *  tor — covers plain spine-leaf templates that don't use vrfs[]. */
    addT2Tenant (params: {
        tenantName: string
        vlanId: number
        /** When provided, attach the tenant's IRB to this T5 VRF so the
         *  subnet is reachable cross-DC (not just L2-stretched within the
         *  fabric). The IRB stays in the MAC-VRF for the L2 stretch
         *  AND gets added to the named VRF's vlans[] so emitJunosT5Vrfs
         *  emits `set routing-instances <vrf> interface irb.<vlanId>`
         *  on every member node. Omit for pure L2-only (IRB sits in
         *  inet.0). */
        attachToVrfId?: string
    }): boolean {
        const topo = this.topology
        if (!params.tenantName.trim()) { return false }
        if (params.vlanId < 1 || params.vlanId > 4094) { return false }

        // Reject if any node already has this VLAN id — idempotent / safe.
        for (const n of topo.nodes) {
            if ((n.vlans ?? []).some(v => v.id === params.vlanId)) { return false }
        }

        // Identify leaves. Prefer the explicit VRF model when available
        // (matches T5 — the same set of "tenant-carrying" leaves).
        const vrfs = (topo as any).vrfs as any[] | undefined
        let leafIndices: number[]
        if (vrfs?.length) {
            const igwSet = new Set<number>()
            const memberSet = new Set<number>()
            for (const v of vrfs) {
                for (const i of (v.interconnectNodes ?? [])) { igwSet.add(i) }
                for (const i of (v.memberNodes ?? [])) { memberSet.add(i) }
            }
            leafIndices = topo.nodes
                .map((_n, i) => i)
                .filter(i => memberSet.has(i) && !igwSet.has(i))
        } else {
            const leafRoles = new Set(['leaf', 'border-leaf', 'tor'])
            leafIndices = topo.nodes
                .map((n, i) => leafRoles.has((n.role ?? '').toLowerCase()) ? i : -1)
                .filter(i => i >= 0)
        }

        if (!leafIndices.length) { return false }

        const updatedNodes = topo.nodes.map((n, idx) => {
            if (!leafIndices.includes(idx)) { return n }
            const existingVlans = n.vlans ?? []
            // Extend any existing trunk-allowed lists on this leaf's ports
            // so the new tenant VLAN actually reaches host-facing ports.
            // Skip access ports (each carries one VLAN and shouldn't be
            // repurposed) and skip routed ports (any port with an IP).
            // \`all\` trunks already carry the new VLAN — no edit needed.
            const updatedPorts = (n.ports ?? []).map(p => {
                if (p.vlanMode !== 'trunk') { return p }
                if (p.ipAddress?.trim() || p.ipv6Address?.trim()) { return p }
                const allowed = (p.trunkAllowedVlans ?? '').trim()
                if (!allowed || allowed.toLowerCase() === 'all') { return p }
                // Parse the existing list; skip if the VLAN is already there
                // (idempotent). Preserve the operator's exact format when
                // appending — just add \`,<vlanId>\` at the tail.
                try {
                    for (const id of parseVlanList(allowed)) {
                        if (id === params.vlanId) { return p }
                    }
                } catch { /* malformed list — leave alone */ }
                return { ...p, trunkAllowedVlans: `${allowed},${params.vlanId}` }
            })
            return {
                ...n,
                vlans: [...existingVlans, { id: params.vlanId, name: params.tenantName }],
                ports: updatedPorts,
            }
        })

        const patch: Partial<Topology> = { nodes: updatedNodes }

        // Optional L3 VRF attach — adds the VLAN to the target VRF's
        // vlans[] so the emitter binds `interface irb.<vlanId>` to
        // that VRF on every member node. Without this, T2 IRBs sit
        // in inet.0 and the subnet isn't advertised as a T5 prefix
        // across the DCI.
        if (params.attachToVrfId && vrfs?.length) {
            const target = vrfs.find(v => v.id === params.attachToVrfId)
            if (target) {
                const updatedVrfs = vrfs.map(v => v.id === params.attachToVrfId
                    ? { ...v, vlans: [...(v.vlans ?? []), params.vlanId] }
                    : v)
                ;(patch as any).vrfs = updatedVrfs
            }
        }

        this._patch(patch)
        this._regenerateConfigs(true)
        return true
    }

    /** Remove a T5 tenant — drops the VrfDefinition AND the tenant VLAN from
     *  the previously-affected nodes. */
    removeT5Tenant (tenantId: string): boolean {
        const topo = this.topology
        const vrfs = (topo as any).vrfs as any[] | undefined
        if (!vrfs?.length) { return false }
        const target = vrfs.find(v => v.id === tenantId)
        if (!target) { return false }

        const tenantVlanIds = new Set<number>(target.vlans ?? [])
        const remaining = vrfs.filter(v => v.id !== tenantId)
        // A VLAN is safe to drop from nodes only if NO remaining VRF still
        // claims it — multi-VRF VLAN sharing is unusual but handle it.
        const stillUsed = new Set<number>()
        for (const v of remaining) { for (const vid of (v.vlans ?? [])) { stillUsed.add(vid) } }
        const droppable = new Set<number>([...tenantVlanIds].filter(id => !stillUsed.has(id)))

        const updatedNodes = topo.nodes.map(n => {
            if (!n.vlans?.length) { return n }
            const next = n.vlans.filter(v => !droppable.has(v.id))
            if (next.length === n.vlans.length) { return n }
            return { ...n, vlans: next }
        })

        this._patch({
            nodes: updatedNodes,
            ...({ vrfs: remaining } as any),
        })
        this._regenerateConfigs(true)
        return true
    }

    // ── Private ────────────────────────────────────────────────────────────

    /** Compute the dci-overlay neighbor list for an iGW node — remote iGWs
     *  in OTHER domains it should peer with via eBGP multihop for EVPN T5
     *  re-origination. Returns [] for non-iGW nodes. */
    private _computeDciOverlayNeighbors (
        nodeIdx: number,
        topo: Topology,
    ): Array<{ ip: string; asn: number; label?: string }> {
        const vrfs = (topo as any).vrfs as any[] | undefined
        if (!vrfs?.length) { return [] }

        // Is the current node in ANY VRF's interconnectNodes? If not, it's
        // not an iGW — return empty list. iGW status drives the dci-overlay
        // group emit.
        const isIgw = vrfs.some(v => Array.isArray(v.interconnectNodes) && v.interconnectNodes.includes(nodeIdx))
        if (!isIgw) { return [] }

        // Domains the current node participates in (via VRFs it's a member of).
        const myDomainIds = new Set<string>()
        for (const v of vrfs) {
            if (!v.memberNodes?.includes(nodeIdx)) { continue }
            if (v.domainId) { myDomainIds.add(v.domainId) }
        }

        // Remote iGWs = nodes in interconnectNodes of any VRF that's in a
        // DIFFERENT domain than ours. Dedup by node index since the same
        // remote iGW may appear in multiple VRFs.
        const remoteIgwIndices = new Set<number>()
        for (const v of vrfs) {
            if (!v.domainId || myDomainIds.has(v.domainId)) { continue }
            for (const idx of (v.interconnectNodes ?? [])) {
                if (idx !== nodeIdx) { remoteIgwIndices.add(idx) }
            }
        }

        // Fallback: derive cross-domain peers via `interconnect.mapsToVrfId`
        // for templates that don't declare `domainId` per-VRF (e.g. the
        // sample-deployment template uses mapsToVrfId chains instead).
        // For every VRF I'm an iGW of, if it links to another VRF via
        // mapsToVrfId, the linked VRF's iGWs are the DCI counterparts.
        if (!remoteIgwIndices.size) {
            for (const v of vrfs) {
                if (!v.interconnectNodes?.includes(nodeIdx)) { continue }
                const targetId = v.interconnect?.mapsToVrfId
                if (!targetId) { continue }
                const target = vrfs.find(x => x.id === targetId)
                if (!target) { continue }
                for (const idx of (target.interconnectNodes ?? [])) {
                    if (idx !== nodeIdx) { remoteIgwIndices.add(idx) }
                }
            }
        }

        // Resolve each remote iGW index to its loopback + AS.
        const out: Array<{ ip: string; asn: number; label?: string }> = []
        for (const idx of remoteIgwIndices) {
            const n = topo.nodes[idx]
            if (!n) { continue }
            const loop = n.loopbackIp?.split('/')[0]
            if (!loop) { continue }
            if (n.asn == null) { continue }
            out.push({ ip: loop, asn: n.asn, label: n.label })
        }
        return out
    }

    private _patchNode (id: string, changes: Partial<TopologyNode>): void {
        this._patch({
            nodes: this.topology.nodes.map(n => n.id === id ? this._relabelOnVendorChange(n, { ...n, ...changes }) : n),
        })
    }

    /**
     * When a device's vendor changes, rename its generated port names to the
     * new vendor's scheme (et-0/0/3 → Ethernet4). Real interface names are
     * left alone, and port ids — what links point at — never change.
     * Skipped when the same edit sets the ports explicitly.
     */
    private _relabelOnVendorChange (prev: TopologyNode, next: TopologyNode): TopologyNode {
        if (prev.vendor === next.vendor || next.ports !== prev.ports) { return next }
        // Mapped to real hardware: its port names are the device's own
        // interfaces (et-0/0/22 looks generated but is real) — never rename.
        if (prev.mapped || next.mapped) { return next }
        const r = relabelPortsForVendor(next.ports ?? [], prev.vendor, next.vendor, next.type)
        return r.renamed ? { ...next, ports: r.ports } : next
    }

    /** Undo/redo mid-gesture: close the open transaction so later patches in
     *  the same gesture start a fresh undo step rather than silently
     *  merging into whatever state undo just restored. */
    private _abortTransaction (): void {
        if (this._txDepth > 0) {
            this._txBase = this._topology$.value
            this._txDirty = false
        }
    }

    private _patch (partial: Partial<Topology>): void {
        if (this._txDepth > 0) {
            if (!this._txDirty) {
                this._history.push(this._txBase ?? this._topology$.value)
                if (this._history.length > HISTORY_LIMIT) { this._history.shift() }
                this._txDirty = true
            }
        } else {
            this._history.push(this._topology$.value)
            if (this._history.length > HISTORY_LIMIT) { this._history.shift() }
        }
        this._future = []
        this._topology$.next({
            ...this.topology, ...partial,
            updatedAt: new Date().toISOString(),
        })
    }

    // Patch without recording a history entry (used for continuous drag updates)
    private _patchSilent (partial: Partial<Topology>): void {
        this._topology$.next({ ...this.topology, ...partial })
    }

    private _empty (name: string): Topology {
        const now = new Date().toISOString()
        return { id: uuid(), name, nodes: [], links: [], annotations: [], createdAt: now, updatedAt: now }
    }
}

/** A saved legacy 'line-h' annotation as the 'line' it visibly drew. */
export function migrateLegacyLine (a: Annotation): Annotation {
    const p = legacyLineToPoints(a.x, a.y, a.width ?? 120, a.height ?? 10, a.rotation ?? 0)
    const { rotation: _r, cornerRadius: _c, fillColor: _f, ...rest } = a
    return {
        ...rest,
        type: 'line',
        ...lineFromPoints(p.x1, p.y1, p.x2, p.y2),
        strokeColor: a.strokeColor ?? '#3b82f6',
        strokeWidth: Math.max(2, a.strokeWidth ?? 3),
        opacity: a.opacity ?? 1,
    }
}
