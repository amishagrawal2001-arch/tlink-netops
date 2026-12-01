// ═════════════════════════════════════════════════════════════════════════════
// Inventory Credential Resolver
//
// Single source of truth for "what SSH user/password should we use to push to
// node X?". The resolver checks the per-node fields first (set via the Info
// tab or by Device Mapper at apply time), and falls back to the user's saved
// device inventory (the `device-inventory` user-prefs key — populated by the
// Device Mapper UI / CSV import / LLDP discovery).
//
// This way a user who imported a CSV into the inventory but never ran "Apply"
// against the topology can still push, as long as the inventory record
// matches the node by hostname or mgmtIp.
// ═════════════════════════════════════════════════════════════════════════════

import { TopologyNode } from '../api/interfaces'

/** Shape of an entry in the persisted inventory.
 *  The credential resolver only reads hostname / mgmtIp / sshUsername /
 *  sshPassword, but the Device Mapper writes vendor / model / serial too —
 *  expose them as optional so the Info-tab "Map from Inventory" action can
 *  copy them onto a node in one click. */
export interface InventoryRecord {
    hostname: string
    mgmtIp?: string
    sshUsername?: string
    sshPassword?: string
    vendor?: string
    model?: string
    serialNumber?: string
    sourceId?: string
}

export interface ResolvedSshCreds {
    username: string
    password: string
    /** Where the creds came from. 'none' when neither field could be resolved. */
    source: 'node' | 'inventory' | 'profile' | 'none'
    /** When source='inventory', the inventory record that matched (for logs). */
    matchedHostname?: string
    /** When a credential profile supplied any part, its name (for logs / UI). */
    profileName?: string
}

/**
 * A reusable login shared by many devices ("lab admin", "prod Juniper").
 * Stored app-wide in prefs (`credential-profiles`, password encrypted at
 * rest by the main process), never inside topology files.
 *
 * A node uses a profile either explicitly (`node.credentialProfileId`) or
 * by match: `vendor` (case-insensitive substring of node.vendor) and/or
 * `hostPattern` (comma-separated globs on the node label, e.g. "dc1-*,lab-?").
 * `isDefault` is the catch-all when nothing more specific applies.
 */
export interface CredentialProfile {
    id: string
    name: string
    username: string
    password?: string
    vendor?: string
    hostPattern?: string
    isDefault?: boolean
}

function globToRegExp (glob: string): RegExp {
    const esc = glob.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
    return new RegExp(`^${esc}$`, 'i')
}

/** Does `profile`'s match rule select this node? A profile with neither
 *  vendor nor hostPattern never auto-matches (only explicit / default). */
export function profileMatches (profile: CredentialProfile, node: Pick<TopologyNode, 'label' | 'vendor'>): boolean {
    const vendorRule = (profile.vendor ?? '').trim().toLowerCase()
    const patterns = (profile.hostPattern ?? '').split(',').map(p => p.trim()).filter(Boolean)
    if (!vendorRule && !patterns.length) { return false }
    if (vendorRule && !(node.vendor ?? '').toLowerCase().includes(vendorRule)) { return false }
    if (patterns.length && !patterns.some(p => globToRegExp(p).test(node.label ?? ''))) { return false }
    return true
}

/**
 * Best profile for a node: vendor+pattern beats pattern-only beats
 * vendor-only beats the default. Ties go to list order.
 */
export function matchCredentialProfile (
    profiles: CredentialProfile[],
    node: Pick<TopologyNode, 'label' | 'vendor'>,
): CredentialProfile | undefined {
    let best: CredentialProfile | undefined
    let bestScore = 0
    for (const p of profiles) {
        if (!profileMatches(p, node)) { continue }
        const score = (p.hostPattern?.trim() ? 2 : 0) + (p.vendor?.trim() ? 1 : 0)
        if (score > bestScore) { best = p; bestScore = score }
    }
    return best ?? profiles.find(p => p.isDefault)
}

/** Load the saved inventory from user-prefs. Returns [] when prefs are
 *  unavailable (e.g. running outside Electron) or the entry doesn't exist. */
export async function loadDeviceInventory (): Promise<InventoryRecord[]> {
    const api = (globalThis as any).netopsAPI ?? (typeof window !== 'undefined' ? (window as any).netopsAPI : undefined)
    if (!api?.prefGet) { return [] }
    try {
        const saved = await api.prefGet('device-inventory')
        return Array.isArray(saved) ? saved as InventoryRecord[] : []
    } catch {
        return []
    }
}

/**
 * Resolve SSH credentials for a node.
 *
 *   1. If node.sshUsername AND node.sshPassword are both present → use them
 *      (source='node').
 *   2. Otherwise, look up the inventory by mgmtIp (preferred) then hostname
 *      (case-insensitive). Fill in whichever side is missing on the node
 *      from the matched record (source='inventory').
 *   3. If still missing either field → source='none'.
 *
 * Returns whichever credentials we could assemble, even if partial — the
 * caller decides whether to push or fail.
 */
export function resolveSshCredentials (
    node: Pick<TopologyNode, 'label' | 'mgmtIp' | 'sshUsername' | 'sshPassword'>
        & Partial<Pick<TopologyNode, 'vendor' | 'credentialProfileId'>>,
    inventory: InventoryRecord[],
    profiles: CredentialProfile[] = [],
): ResolvedSshCreds {
    // 0. An explicitly attached profile is the operator saying "use this login".
    if (node.credentialProfileId) {
        const p = profiles.find(x => x.id === node.credentialProfileId)
        if (p) {
            const username = (p.username ?? '').trim()
            const password = p.password ?? ''
            return { username, password, source: username && password ? 'profile' : 'none', profileName: p.name }
        }
    }

    let username = (node.sshUsername ?? '').trim()
    let password = node.sshPassword ?? ''
    let source: ResolvedSshCreds['source'] = 'node'
    let matchedHostname: string | undefined
    let profileName: string | undefined

    if (!username || !password) {
        // Both fields missing or one missing — try inventory fallback.
        const host = (node.mgmtIp ?? '').split('/')[0].trim().toLowerCase()
        const label = (node.label ?? '').toLowerCase()
        const match = inventory.find(d => {
            const ip = (d.mgmtIp ?? '').split('/')[0].trim().toLowerCase()
            const hn = (d.hostname ?? '').toLowerCase()
            return (host && ip && ip === host) || (label && hn && hn === label)
        })
        if (match) {
            matchedHostname = match.hostname
            if (!username && match.sshUsername) {
                username = match.sshUsername.trim()
                source = 'inventory'
            }
            if (!password && match.sshPassword) {
                password = match.sshPassword
                source = 'inventory'
            }
        }
    }

    // Still missing → matching credential profile, then the default profile.
    if (!username || !password) {
        const p = matchCredentialProfile(profiles, { label: node.label, vendor: node.vendor })
        if (p) {
            if (!username && p.username) { username = p.username.trim(); source = 'profile'; profileName = p.name }
            if (!password && p.password) { password = p.password; source = 'profile'; profileName = p.name }
        }
    }

    if (!username || !password) {
        return { username, password, source: 'none', matchedHostname, profileName }
    }
    return { username, password, source, matchedHostname, profileName }
}
