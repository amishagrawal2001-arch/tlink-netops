import {
    ChangeDetectionStrategy, ChangeDetectorRef, Component,
    EventEmitter, Input, OnDestroy, OnInit, Output,
} from '@angular/core'
import { Subscription } from 'rxjs'
import { TopologyNode } from '../api/interfaces'
import { CredentialProfile, matchCredentialProfile } from '../services/inventory-creds'
import { credentialStore, nodeCreds } from '../services/credential-store'

/** Editable copy of a profile. `password` stays undefined unless the user
 *  types a new one, so saving never round-trips the secret through a field. */
interface Draft extends CredentialProfile {
    newPassword?: string
    clearPassword?: boolean
}

/**
 * Credential Profiles — app-wide shared logins.
 *
 * One profile ("lab admin") replaces typing the same user/pass into every
 * node. Nodes pick one up explicitly (Info tab / bulk edit) or by rule:
 * vendor and/or hostname glob, with an optional catch-all default.
 * Passwords are encrypted at rest by the main process and never written
 * into topology files.
 */
@Component({
    selector: 'credential-profiles',
    templateUrl: './credential-profiles.component.pug',
    styleUrls: ['./bulk-dialog.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CredentialProfilesComponent implements OnInit, OnDestroy {
    /** Current topology nodes — used for the "applies to" preview only. */
    @Input() nodes: TopologyNode[] = []
    @Output() closed = new EventEmitter<void>()

    drafts: Draft[] = []
    selectedId: string | null = null
    saving = false
    error = ''
    private _sub?: Subscription

    constructor (private cdr: ChangeDetectorRef) {}

    ngOnInit (): void {
        void credentialStore.ensureLoaded().then(() => this._loadDrafts())
        this._sub = credentialStore.changed$.subscribe(() => this.cdr.markForCheck())
    }

    ngOnDestroy (): void { this._sub?.unsubscribe() }

    private _loadDrafts (): void {
        this.drafts = credentialStore.profiles.map(p => ({ ...p }))
        this.selectedId = this.drafts[0]?.id ?? null
        this.cdr.markForCheck()
    }

    get selected (): Draft | undefined { return this.drafts.find(d => d.id === this.selectedId) }

    add (): void {
        const id = `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        this.drafts = [...this.drafts, { id, name: `Profile ${this.drafts.length + 1}`, username: '', isDefault: this.drafts.length === 0 }]
        this.selectedId = id
        this.cdr.markForCheck()
    }

    remove (d: Draft): void {
        const users = this.nodes.filter(n => n.credentialProfileId === d.id).length
        if (users && !confirm(`${users} node(s) are explicitly attached to "${d.name}". They will fall back to their own credentials / other profiles. Delete it?`)) { return }
        this.drafts = this.drafts.filter(x => x.id !== d.id)
        if (this.selectedId === d.id) { this.selectedId = this.drafts[0]?.id ?? null }
        this.cdr.markForCheck()
    }

    setDefault (d: Draft, on: boolean): void {
        for (const x of this.drafts) { x.isDefault = on && x.id === d.id }
        this.cdr.markForCheck()
    }

    hasSavedPassword (d: Draft): boolean { return !!d.password && !d.clearPassword }

    /** Nodes in this topology that would use `d` (explicitly or by rule),
     *  evaluated against the DRAFT list so the preview updates live. */
    appliesTo (d: Draft): { explicit: number; matched: number } {
        let explicit = 0, matched = 0
        for (const n of this.nodes) {
            if (n.credentialProfileId === d.id) { explicit++; continue }
            if (n.credentialProfileId) { continue }
            if ((n.sshUsername ?? '').trim() && n.sshPassword) { continue }   // node's own login wins
            if (matchCredentialProfile(this.drafts, n)?.id === d.id) { matched++ }
        }
        return { explicit, matched }
    }

    /** Topology nodes with no usable login under the SAVED configuration. */
    get uncoveredCount (): number {
        return this.nodes.filter(n => n.type !== 'host' && n.type !== 'server' && n.type !== 'pc' && n.type !== 'cloud' && n.type !== 'bridge')
            .filter(n => { const c = nodeCreds(n); return !c.username || !c.password }).length
    }

    async save (): Promise<void> {
        this.error = ''
        const names = new Set<string>()
        for (const d of this.drafts) {
            const name = d.name.trim()
            if (!name) { this.error = 'Every profile needs a name.'; this.cdr.markForCheck(); return }
            if (names.has(name.toLowerCase())) { this.error = `Duplicate profile name "${name}".`; this.cdr.markForCheck(); return }
            names.add(name.toLowerCase())
            if (!d.username.trim()) { this.error = `"${name}" needs a username.`; this.cdr.markForCheck(); return }
        }
        const out: CredentialProfile[] = this.drafts.map(d => {
            const password = d.newPassword ? d.newPassword : (d.clearPassword ? undefined : d.password)
            return {
                id: d.id,
                name: d.name.trim(),
                username: d.username.trim(),
                ...(password ? { password } : {}),
                ...(d.vendor?.trim() ? { vendor: d.vendor.trim() } : {}),
                ...(d.hostPattern?.trim() ? { hostPattern: d.hostPattern.trim() } : {}),
                isDefault: !!d.isDefault,
            }
        })
        this.saving = true
        this.cdr.markForCheck()
        try {
            await credentialStore.saveProfiles(out)
            this._loadDrafts()
            this.closed.emit()
        } catch (e) {
            this.error = `Could not save: ${(e as Error).message}`
        } finally {
            this.saving = false
            this.cdr.markForCheck()
        }
    }

    close (): void { this.closed.emit() }

    trackById (_i: number, d: Draft): string { return d.id }
}
