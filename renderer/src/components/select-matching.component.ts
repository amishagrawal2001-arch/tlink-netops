import {
    ChangeDetectionStrategy, ChangeDetectorRef, Component,
    EventEmitter, Input, OnInit, Output,
} from '@angular/core'
import { Annotation, NodeType, TopologyNode, NODE_TYPE_META } from '../api/interfaces'
import { NodeQuery, distinctCounts, effectiveRole, queryNodes } from '../services/node-query'
import { nodeHasCreds } from '../services/credential-store'

export interface SelectMatchingResult {
    ids: string[]
    mode: 'replace' | 'add' | 'remove'
}

/**
 * Edit ▸ Select Matching… — build a selection from attributes instead of
 * clicking 200 icons: name glob / regex, role, vendor, type, model, zone,
 * and "has no login / no mgmt IP" (handy before a push).
 */
@Component({
    selector: 'select-matching',
    templateUrl: './select-matching.component.pug',
    styleUrls: ['./bulk-dialog.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SelectMatchingComponent implements OnInit {
    @Input() nodes: TopologyNode[] = []
    @Input() annotations: Annotation[] = []
    /** Seed the form (e.g. from Select Similar → "refine…"). */
    @Input() initial: NodeQuery | null = null
    @Output() selected = new EventEmitter<SelectMatchingResult>()
    @Output() closed = new EventEmitter<void>()

    name = ''
    roles = new Set<string>()
    vendors = new Set<string>()
    types = new Set<string>()
    model = ''
    zoneId = ''
    login: 'any' | 'missing' | 'present' = 'any'
    mgmtIp: 'any' | 'missing' | 'present' = 'any'

    roleOptions: Array<{ value: string; count: number }> = []
    vendorOptions: Array<{ value: string; count: number }> = []
    typeOptions: Array<{ value: string; count: number }> = []
    readonly typeMeta: Record<string, { label: string }> = NODE_TYPE_META

    constructor (private cdr: ChangeDetectorRef) {}

    get zones (): Annotation[] { return this.annotations.filter(a => a.isZone) }

    ngOnInit (): void {
        this.roleOptions = distinctCounts(this.nodes, effectiveRole)
        this.vendorOptions = distinctCounts(this.nodes, n => (n.vendor ?? '').trim())
        this.typeOptions = distinctCounts(this.nodes, n => n.type)
        const q = this.initial
        if (q) {
            this.name = q.name ?? ''
            q.roles?.forEach(r => this.roles.add(r))
            q.vendors?.forEach(v => this.vendors.add(v))
            q.types?.forEach(t => this.types.add(t))
            this.model = q.model ?? ''
        }
    }

    toggle<T> (set: Set<T>, v: T): void {
        if (set.has(v)) { set.delete(v) } else { set.add(v) }
        this.cdr.markForCheck()
    }

    get query (): NodeQuery {
        const zone = this.zones.find(z => z.id === this.zoneId)
        return {
            name: this.name,
            roles: [...this.roles],
            vendors: [...this.vendors],
            types: [...this.types] as NodeType[],
            model: this.model,
            zoneNodeIds: zone ? (zone.zoneNodeIds ?? []) : undefined,
            login: this.login,
            mgmtIp: this.mgmtIp,
        }
    }

    get result (): { nodes: TopologyNode[]; error?: string } {
        return queryNodes(this.nodes, this.query, nodeHasCreds)
    }

    get preview (): string {
        const r = this.result
        if (r.error) { return '' }
        const names = r.nodes.slice(0, 6).map(n => n.label).join(', ')
        return r.nodes.length > 6 ? `${names}, … +${r.nodes.length - 6} more` : names
    }

    clear (): void {
        this.name = ''; this.model = ''; this.zoneId = ''
        this.roles.clear(); this.vendors.clear(); this.types.clear()
        this.login = 'any'; this.mgmtIp = 'any'
        this.cdr.markForCheck()
    }

    apply (mode: SelectMatchingResult['mode']): void {
        const r = this.result
        if (r.error) { return }
        this.selected.emit({ ids: r.nodes.map(n => n.id), mode })
    }

    close (): void { this.closed.emit() }
}
