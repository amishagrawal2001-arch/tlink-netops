import {
    ChangeDetectionStrategy, ChangeDetectorRef, Component,
    EventEmitter, Input, OnDestroy, OnInit, Output,
} from '@angular/core'
import { Subscription } from 'rxjs'
import { NodeRole, NODE_ROLE_META, TopologyNode } from '../api/interfaces'
import { TopologyService } from '../services/topology.service'
import { credentialStore, nodeCreds } from '../services/credential-store'
import { RenameOrder, RenamePlan, planRename } from '../services/bulk-rename'

/** Plain (non-sequenced) fields the dialog can set on many nodes at once. */
type FieldKey =
    | 'vendor' | 'model' | 'image' | 'role' | 'description'
    | 'credentialProfileId' | 'sshUsername' | 'sshPassword' | 'sshPort'
    | 'ospfArea' | 'isisLevel' | 'pollMethod' | 'telemetryEnabled' | 'mplsLdp'

const NUMERIC: ReadonlySet<FieldKey> = new Set(['sshPort', 'ospfArea', 'isisLevel'])
const BOOLEAN: ReadonlySet<FieldKey> = new Set(['telemetryEnabled', 'mplsLdp'])
/** Fields that don't affect generated startup configs — skip the regen. */
const NO_REGEN: ReadonlySet<string> = new Set(['description', 'credentialProfileId', 'sshUsername', 'sshPassword', 'sshPort', 'pollMethod', 'image'])

/** Natural sort so leaf-2 comes before leaf-10. */
const byLabel = (a: TopologyNode, b: TopologyNode): number =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })

function ipToInt (ip: string): number | null {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim())
    if (!m) { return null }
    const o = m.slice(1).map(Number)
    if (o.some(x => x > 255)) { return null }
    return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]
}
const intToIp = (n: number): string => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')

/**
 * Bulk Edit — set the same fields on many selected devices in one step.
 *
 * Each field shows the shared value, or "mixed" when the selection
 * disagrees. Only fields the user touches are written; a touched field left
 * blank clears it. ASN and management IP can instead count up per device
 * (sorted by hostname). The whole edit is one undo step and one config
 * regeneration, so it stays fast on hundreds of nodes.
 */
@Component({
    selector: 'bulk-node-edit',
    templateUrl: './bulk-node-edit.component.pug',
    styleUrls: ['./bulk-dialog.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BulkNodeEditComponent implements OnInit, OnDestroy {
    @Input() nodeIds: string[] = []
    @Output() closed = new EventEmitter<void>()
    @Output() applied = new EventEmitter<string>()

    readonly roles = Object.keys(NODE_ROLE_META) as NodeRole[]
    readonly roleMeta = NODE_ROLE_META

    values: Record<FieldKey, string> = {} as any
    mixed: Partial<Record<FieldKey, number>> = {}
    touched = new Set<FieldKey>()

    asnMode: 'keep' | 'same' | 'sequence' = 'keep'
    asnStart = ''
    mgmtMode: 'keep' | 'sequence' | 'clear' = 'keep'
    mgmtStart = ''
    mgmtPrefixLen = ''

    // Hostname rename (pattern or find/replace) — see bulk-rename.ts
    renameMode: 'none' | 'pattern' | 'replace' = 'none'
    readonly tokenHelp = 'Tokens: {n} number · {n:3} zero-padded · {old} current name · {role} · {vendor}'
    renamePattern = ''
    renameStart = '1'
    renameStep = '1'
    renameOrder: RenameOrder = 'name'
    renameFind = ''
    renameReplace = ''
    renameRegex = false
    renameCase = false

    error = ''
    private _sub?: Subscription

    constructor (private svc: TopologyService, private cdr: ChangeDetectorRef) {}

    get nodes (): TopologyNode[] {
        const ids = new Set(this.nodeIds)
        return this.svc.topology.nodes.filter(n => ids.has(n.id)).sort(byLabel)
    }

    get profiles () { return credentialStore.profiles }

    ngOnInit (): void {
        this._seed()
        void credentialStore.ensureLoaded().then(() => this.cdr.markForCheck())
        this._sub = credentialStore.changed$.subscribe(() => this.cdr.markForCheck())
    }

    ngOnDestroy (): void { this._sub?.unsubscribe() }

    private _seed (): void {
        const nodes = this.nodes
        const keys: FieldKey[] = ['vendor', 'model', 'image', 'role', 'description', 'credentialProfileId',
            'sshUsername', 'sshPassword', 'sshPort', 'ospfArea', 'isisLevel', 'pollMethod', 'telemetryEnabled', 'mplsLdp']
        for (const k of keys) { this._seedField(k, nodes) }
        const asns = new Set(nodes.map(n => n.asn ?? ''))
        if (asns.size === 1) { this.asnStart = String([...asns][0] ?? '') }
    }

    private _seedField (k: FieldKey, nodes = this.nodes): void {
        delete this.mixed[k]
        if (k === 'sshPassword') { this.values[k] = ''; return }   // never echo secrets
        const distinct = new Set(nodes.map(n => this._read(n, k)))
        if (distinct.size <= 1) {
            this.values[k] = [...distinct][0] ?? ''
        } else {
            this.values[k] = ''
            this.mixed[k] = distinct.size
        }
    }

    private _read (n: TopologyNode, k: FieldKey): string {
        const v = (n as any)[k]
        if (BOOLEAN.has(k)) { return v ? 'yes' : 'no' }
        return v == null ? '' : String(v)
    }

    set (k: FieldKey, v: string): void {
        this.values[k] = v
        this.touched.add(k)
        this.error = ''
    }

    /** Undo the user's edit of one field (back to the selection's value). */
    reset (k: FieldKey): void {
        this.touched.delete(k)
        this._seedField(k)
        this.cdr.markForCheck()
    }

    placeholder (k: FieldKey, fallback = ''): string {
        if (k === 'sshPassword') { return 'unchanged — type to set on all' }
        return this.mixed[k] ? `mixed (${this.mixed[k]} values) — type to set all` : fallback
    }

    /** How many selected devices end up with a usable login, for the footer. */
    get loginCoverage (): string {
        const nodes = this.nodes
        const ok = nodes.filter(n => { const c = nodeCreds(n); return c.username && c.password }).length
        return `${ok}/${nodes.length} selected devices currently have a usable login`
    }

    get changeCount (): number {
        return this.touched.size + (this.asnMode !== 'keep' ? 1 : 0) + (this.mgmtMode !== 'keep' ? 1 : 0)
            + (this.renameMode !== 'none' ? 1 : 0)
    }

    /** Live old → new hostname preview (null when rename is off). */
    get renamePlan (): RenamePlan | null {
        if (this.renameMode === 'none') { return null }
        return planRename(this.nodes, this.svc.topology.nodes, {
            mode: this.renameMode,
            pattern: this.renamePattern,
            start: Number(this.renameStart),
            step: Number(this.renameStep),
            order: this.renameOrder,
            find: this.renameFind,
            replaceWith: this.renameReplace,
            regex: this.renameRegex,
            caseSensitive: this.renameCase,
        })
    }

    /** Devices mapped to inventory by hostname lose that link when renamed. */
    get renameBreaksMapping (): number {
        const plan = this.renamePlan
        if (!plan) { return 0 }
        const changed = new Set(plan.rows.filter(r => r.next !== r.old).map(r => r.id))
        return this.nodes.filter(n => changed.has(n.id) && n.mapped && n.mappedBy === 'hostname').length
    }

    /** Build per-node patches; returns null (and sets `error`) when invalid. */
    buildUpdates (): Array<{ id: string; changes: Partial<TopologyNode> }> | null {
        const base: Partial<TopologyNode> = {}
        for (const k of this.touched) {
            const raw = (this.values[k] ?? '').trim()
            if (k === 'sshPassword') {
                if (raw) { (base as any)[k] = this.values[k] } else { (base as any)[k] = undefined }
                continue
            }
            if (raw === '') { (base as any)[k] = undefined; continue }
            if (NUMERIC.has(k)) {
                const n = Number(raw)
                if (!Number.isInteger(n) || n < 0) { this.error = `${k}: "${raw}" is not a whole number`; return null }
                if (k === 'sshPort' && (n < 1 || n > 65535)) { this.error = 'SSH port must be 1–65535'; return null }
                if (k === 'isisLevel' && ![1, 2, 12].includes(n)) { this.error = 'IS-IS level must be 1, 2 or 12'; return null }
                ;(base as any)[k] = n
                continue
            }
            if (BOOLEAN.has(k)) { (base as any)[k] = raw === 'yes'; continue }
            ;(base as any)[k] = raw
        }
        // Typing a login means "use this login" — detach any explicit profile
        // unless the user also picked one, since an attached profile wins.
        if ((this.touched.has('sshUsername') || this.touched.has('sshPassword')) && !this.touched.has('credentialProfileId')) {
            base.credentialProfileId = undefined
        }

        const nodes = this.nodes
        let asnStart = 0
        if (this.asnMode !== 'keep') {
            asnStart = Number(this.asnStart)
            if (!Number.isInteger(asnStart) || asnStart < 1 || asnStart > 4294967295) { this.error = 'ASN must be 1–4294967295'; return null }
            if (this.asnMode === 'sequence' && asnStart + nodes.length - 1 > 4294967295) { this.error = 'ASN sequence runs past 4294967295'; return null }
        }
        let ipStart = 0
        let suffix = ''
        if (this.mgmtMode === 'sequence') {
            const ip = ipToInt(this.mgmtStart)
            if (ip === null) { this.error = `Start IP "${this.mgmtStart}" is not a valid IPv4 address`; return null }
            if (ip + nodes.length - 1 > 0xFFFFFFFF) { this.error = 'IP sequence runs past 255.255.255.255'; return null }
            ipStart = ip
            const pl = this.mgmtPrefixLen.trim()
            if (pl) {
                const n = Number(pl)
                if (!Number.isInteger(n) || n < 0 || n > 32) { this.error = 'Prefix length must be 0–32'; return null }
                suffix = `/${n}`
            }
        }

        let newLabels: Map<string, string> | null = null
        const plan = this.renamePlan
        if (plan) {
            if (plan.error) { this.error = plan.error; return null }
            if (plan.conflicts) { this.error = `${plan.conflicts} rename conflict(s) — see the preview`; return null }
            newLabels = new Map(plan.rows.filter(r => r.next !== r.old).map(r => [r.id, r.next]))
        }

        return nodes.map((n, i) => {
            const changes: Partial<TopologyNode> = { ...base }
            const label = newLabels?.get(n.id)
            if (label) { changes.label = label }
            if (this.asnMode === 'same') { changes.asn = asnStart }
            if (this.asnMode === 'sequence') { changes.asn = asnStart + i }
            if (this.mgmtMode === 'sequence') { changes.mgmtIp = intToIp(ipStart + i) + suffix }
            if (this.mgmtMode === 'clear') { changes.mgmtIp = undefined }
            return { id: n.id, changes }
        })
    }

    /** First few rows of the sequenced values, so the user sees the order. */
    get sequencePreview (): string[] {
        if (this.asnMode !== 'sequence' && this.mgmtMode !== 'sequence') { return [] }
        const ip = ipToInt(this.mgmtStart)
        const asn = Number(this.asnStart)
        return this.nodes.slice(0, 4).map((n, i) => {
            const parts = [n.label]
            if (this.mgmtMode === 'sequence' && ip !== null) { parts.push(intToIp(ip + i)) }
            if (this.asnMode === 'sequence' && Number.isInteger(asn)) { parts.push(`AS ${asn + i}`) }
            return parts.join(' → ')
        })
    }

    apply (): void {
        const updates = this.buildUpdates()
        if (!updates) { this.cdr.markForCheck(); return }
        if (!this.changeCount) { this.closed.emit(); return }
        const keys = new Set<string>([...this.touched])
        if (this.asnMode !== 'keep') { keys.add('asn') }
        if (this.renameMode !== 'none') { keys.add('hostname') }
        const regen = [...keys].some(k => !NO_REGEN.has(k))
        this.svc.updateNodes(updates, regen)
        this.applied.emit(`Updated ${updates.length} device(s): ${[...keys, ...(this.mgmtMode !== 'keep' ? ['mgmtIp'] : [])].join(', ')}`)
        this.closed.emit()
    }

    close (): void { this.closed.emit() }
}
