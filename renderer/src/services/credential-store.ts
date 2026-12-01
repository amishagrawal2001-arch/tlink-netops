// ═════════════════════════════════════════════════════════════════════════════
// Credential store — app-wide credential profiles + cached device inventory
//
// One synchronous place every SSH caller asks "which login for this node?"
// (`nodeCreds`). Profiles live in prefs under `credential-profiles`; the main
// process encrypts their passwords at rest. The inventory cache mirrors the
// `device-inventory` pref so sync callers get the same fallback the async
// resolver had.
//
// Module singleton (not Angular DI) so plain services and helper functions
// can use it as well as components.
// ═════════════════════════════════════════════════════════════════════════════

import { Subject } from 'rxjs'
import type { TopologyNode } from '../api/interfaces'
import {
    CredentialProfile, InventoryRecord, ResolvedSshCreds,
    loadDeviceInventory, resolveSshCredentials,
} from './inventory-creds'

const PREF_KEY = 'credential-profiles'

function api (): any {
    return (globalThis as any).netopsAPI ?? (typeof window !== 'undefined' ? (window as any).netopsAPI : undefined)
}

export class CredentialStore {
    profiles: CredentialProfile[] = []
    inventory: InventoryRecord[] = []
    /** Emits after profiles or inventory change, so open panels can refresh. */
    readonly changed$ = new Subject<void>()
    private _loading: Promise<void> | null = null

    /** Load once; later calls reuse the same promise. */
    ensureLoaded (): Promise<void> {
        if (!this._loading) { this._loading = this.reload() }
        return this._loading
    }

    async reload (): Promise<void> {
        const a = api()
        try {
            const saved = a?.prefGet ? await a.prefGet(PREF_KEY) : null
            this.profiles = Array.isArray(saved) ? saved.filter((p: any) => p && p.id && p.name) : []
        } catch { this.profiles = [] }
        this.inventory = await loadDeviceInventory()
        this.changed$.next()
    }

    async refreshInventory (): Promise<void> {
        this.inventory = await loadDeviceInventory()
        this.changed$.next()
    }

    async saveProfiles (profiles: CredentialProfile[]): Promise<void> {
        // At most one default.
        let seenDefault = false
        this.profiles = profiles.map(p => {
            const isDefault = !!p.isDefault && !seenDefault
            if (isDefault) { seenDefault = true }
            return { ...p, isDefault }
        })
        const a = api()
        if (a?.prefSet) { await a.prefSet(PREF_KEY, this.profiles) }
        this.changed$.next()
    }

    byId (id?: string): CredentialProfile | undefined {
        return id ? this.profiles.find(p => p.id === id) : undefined
    }
}

export const credentialStore = new CredentialStore()

/** Effective SSH login for a node: explicit profile → node fields →
 *  inventory → matching profile → default profile. */
export function nodeCreds (node: TopologyNode): ResolvedSshCreds {
    return resolveSshCredentials(node, credentialStore.inventory, credentialStore.profiles)
}

/** True when a node has a usable management address AND a full login. */
export function nodeHasCreds (node: TopologyNode): boolean {
    const c = nodeCreds(node)
    return !!c.username && !!c.password
}
