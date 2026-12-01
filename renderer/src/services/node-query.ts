// ═════════════════════════════════════════════════════════════════════════════
// Node query — "select every node that looks like this"
//
// Backs Edit ▸ Select Matching… and right-click ▸ Select Similar. Pure so it
// can be unit-tested and reused (e.g. by a future table view filter).
// ═════════════════════════════════════════════════════════════════════════════

import type { NodeType, TopologyNode } from '../api/interfaces'

export interface NodeQuery {
    /** Hostname match: comma-separated globs (`dc1-leaf-*, spine-?`) or a
     *  `/regex/flags` literal. Blank = any. Case-insensitive globs. */
    name?: string
    /** Role (explicit `node.role`, else inferred from the label). Empty = any. */
    roles?: string[]
    /** Vendor, case-insensitive exact match on the trimmed value. Empty = any.
     *  The pseudo-value '' selects nodes with no vendor set. */
    vendors?: string[]
    types?: NodeType[]
    /** Case-insensitive substring of node.model. */
    model?: string
    /** Only nodes inside this zone annotation (by membership list). */
    zoneNodeIds?: string[]
    login?: 'any' | 'missing' | 'present'
    mgmtIp?: 'any' | 'missing' | 'present'
}

/** Role from an explicit tag, else from the label — same rules the config
 *  emitter uses (`_regenerateConfigs`), so "leaf" means the same everywhere. */
export function effectiveRole (node: Pick<TopologyNode, 'role' | 'label'>): string {
    if (node.role && node.role !== 'custom') { return node.role }
    const lbl = (node.label ?? '').toLowerCase()
    if (lbl.includes('super-spine')) { return 'super-spine' }
    if (lbl.includes('spine'))       { return 'spine' }
    if (lbl.includes('border-leaf') || lbl.includes('borderleaf')) { return 'border-leaf' }
    if (lbl.includes('leaf'))        { return 'leaf' }
    if (lbl.includes('tor'))         { return 'tor' }
    if (lbl.includes('core'))        { return 'core' }
    if (lbl.includes('access'))      { return 'access' }
    return 'custom'
}

function globToRegExp (glob: string): RegExp {
    const esc = glob.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
    return new RegExp(`^${esc}$`, 'i')
}

/**
 * Compile the name field. Returns null for "match everything", or an error
 * string for an invalid regex so the UI can show it instead of throwing.
 */
export function compileNameMatcher (name?: string): ((label: string) => boolean) | null | string {
    const raw = (name ?? '').trim()
    if (!raw) { return null }
    const re = /^\/(.*)\/([a-z]*)$/.exec(raw)
    if (re) {
        try {
            const rx = new RegExp(re[1], re[2].replace(/[gy]/g, ''))
            return (label) => rx.test(label)
        } catch (e) {
            return `Invalid regex: ${(e as Error).message}`
        }
    }
    const globs = raw.split(',').map(g => g.trim()).filter(Boolean).map(globToRegExp)
    return (label) => globs.some(g => g.test(label))
}

export function queryNodes (
    nodes: TopologyNode[],
    q: NodeQuery,
    hasLogin: (n: TopologyNode) => boolean = (n) => !!(n.sshUsername && n.sshPassword),
): { nodes: TopologyNode[]; error?: string } {
    const nameMatch = compileNameMatcher(q.name)
    if (typeof nameMatch === 'string') { return { nodes: [], error: nameMatch } }
    const roles = q.roles?.length ? new Set(q.roles) : null
    const vendors = q.vendors?.length ? new Set(q.vendors.map(v => v.trim().toLowerCase())) : null
    const types = q.types?.length ? new Set(q.types) : null
    const model = (q.model ?? '').trim().toLowerCase()
    const zone = q.zoneNodeIds ? new Set(q.zoneNodeIds) : null

    const out = nodes.filter(n => {
        if (nameMatch && !nameMatch(n.label ?? '')) { return false }
        if (roles && !roles.has(effectiveRole(n))) { return false }
        if (vendors && !vendors.has((n.vendor ?? '').trim().toLowerCase())) { return false }
        if (types && !types.has(n.type)) { return false }
        if (model && !(n.model ?? '').toLowerCase().includes(model)) { return false }
        if (zone && !zone.has(n.id)) { return false }
        if (q.mgmtIp === 'missing' && (n.mgmtIp ?? '').trim()) { return false }
        if (q.mgmtIp === 'present' && !(n.mgmtIp ?? '').trim()) { return false }
        if (q.login === 'missing' && hasLogin(n)) { return false }
        if (q.login === 'present' && !hasLogin(n)) { return false }
        return true
    })
    return { nodes: out }
}

/** Distinct values (with counts) for building filter dropdowns. */
export function distinctCounts (nodes: TopologyNode[], pick: (n: TopologyNode) => string): Array<{ value: string; count: number }> {
    const m = new Map<string, number>()
    for (const n of nodes) { const v = pick(n); m.set(v, (m.get(v) ?? 0) + 1) }
    return [...m.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true }))
}

/** "Select Similar": same effective role, vendor and type as the seed. */
export function similarQuery (seed: TopologyNode): NodeQuery {
    return {
        roles: [effectiveRole(seed)],
        vendors: [(seed.vendor ?? '').trim()],
        types: [seed.type],
    }
}
