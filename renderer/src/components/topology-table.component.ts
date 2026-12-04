import {
    ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, EventEmitter,
    HostListener, Input, OnDestroy, OnInit, Output, ViewChild,
} from '@angular/core'
import { Subscription } from 'rxjs'
import { TopologyService } from '../services/topology.service'
import {
    CellEdit, CellError, CellRange, TableColumn, TableEntity, TableRow,
    buildTable, filterRows, normRange, parseClipboard, planCellEdits, planPaste, sortRows, toTsv,
} from '../services/table-model'

export interface TableCanvasSelection { nodeIds: string[]; linkIds: string[] }

const ROW_H = 26
const OVERSCAN = 12

/**
 * View ▸ Table View — devices, interfaces and links as a spreadsheet.
 *
 * Click / shift-click / drag to select cells; type or Enter to edit; Delete
 * clears; Ctrl+C copies a range as TSV; Ctrl+V pastes TSV from Excel or
 * Sheets (one value fills the whole selection). Every edit or paste is one
 * undo step (Ctrl+Z works here too) and invalid cells are reported, not
 * written. Rows are virtualised so a few thousand interfaces stay smooth.
 */
@Component({
    selector: 'topology-table',
    templateUrl: './topology-table.component.pug',
    styleUrls: ['./topology-table.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TopologyTableComponent implements OnInit, OnDestroy {
    /** Canvas selection, for the "Only selected" filter. */
    @Input() selectedNodeIds: string[] = []
    @Input() entity: TableEntity = 'nodes'
    @Output() selectOnCanvas = new EventEmitter<TableCanvasSelection>()
    @Output() closed = new EventEmitter<void>()

    @ViewChild('scroller', { static: true }) scroller!: ElementRef<HTMLDivElement>

    readonly rowH = ROW_H
    columns: TableColumn[] = []
    rows: TableRow[] = []
    private _allRows: TableRow[] = []
    counts = { nodes: 0, ports: 0, links: 0 }

    filter = ''
    /** Start filtered to the canvas selection (default: when 2+ selected). */
    @Input() onlySelected = false
    sortKey: string | null = null
    sortDir: 1 | -1 = 1

    active = { r: 0, c: 0 }
    anchor = { r: 0, c: 0 }
    editing: { r: number; c: number; text: string } | null = null

    status = ''
    errors: CellError[] = []
    private _errorCells = new Set<string>()

    private _scrollTop = 0
    private _viewportH = 600
    private _dragging = false
    private _sub?: Subscription

    constructor (private svc: TopologyService, private cdr: ChangeDetectorRef) {}

    ngOnInit (): void {
        if (this.selectedNodeIds.length > 1) { this.onlySelected = true }
        this._sub = this.svc.topology$.subscribe(() => this._rebuild())
        setTimeout(() => {
            this._measure()
            this.scroller.nativeElement.focus()
        })
    }

    ngOnDestroy (): void { this._sub?.unsubscribe() }

    // ── Data ────────────────────────────────────────────────────────────────

    private _rebuild (): void {
        const topo = this.svc.topology
        const ids = new Set(topo.nodes.map(n => n.id))
        this.counts = {
            nodes: topo.nodes.length,
            ports: topo.nodes.reduce((s, n) => s + n.ports.length, 0),
            links: topo.links.filter(l => ids.has(l.sourceNodeId) && ids.has(l.targetNodeId)).length,
        }
        const t = buildTable(topo, this.entity)
        this.columns = t.columns
        this._allRows = t.rows
        this.refilter()
    }

    refilter (): void {
        let rows = this._allRows
        if (this.onlySelected && this.selectedNodeIds.length) {
            const sel = new Set(this.selectedNodeIds)
            rows = rows.filter(r => r.nodeIds.some(id => sel.has(id)))
        }
        rows = filterRows(rows, this.columns, this.filter)
        this.rows = sortRows(rows, this.sortKey, this.sortDir)
        const maxR = Math.max(0, this.rows.length - 1)
        this.active = { r: Math.min(this.active.r, maxR), c: Math.min(this.active.c, this.columns.length - 1) }
        this.anchor = { r: Math.min(this.anchor.r, maxR), c: Math.min(this.anchor.c, this.columns.length - 1) }
        this.cdr.markForCheck()
    }

    setEntity (e: TableEntity): void {
        if (e === this.entity) { return }
        this.commitEdit()
        this.entity = e
        this.sortKey = null
        this.filter = ''
        this.active = { r: 0, c: 0 }
        this.anchor = { r: 0, c: 0 }
        this.errors = []
        this._errorCells.clear()
        this.status = ''
        this.scroller.nativeElement.scrollTop = 0
        this._scrollTop = 0
        this._rebuild()
        this.scroller.nativeElement.focus()
    }

    toggleSort (key: string, ev: MouseEvent): void {
        ev.stopPropagation()
        if (this.sortKey !== key) { this.sortKey = key; this.sortDir = 1 } else if (this.sortDir === 1) { this.sortDir = -1 } else { this.sortKey = null }
        this.refilter()
    }

    // ── Virtual scroll ──────────────────────────────────────────────────────

    get firstIndex (): number { return Math.max(0, Math.floor(this._scrollTop / ROW_H) - OVERSCAN) }
    get lastIndex (): number {
        return Math.min(this.rows.length, Math.ceil((this._scrollTop + this._viewportH) / ROW_H) + OVERSCAN)
    }
    get visibleRows (): Array<{ row: TableRow; r: number }> {
        const out: Array<{ row: TableRow; r: number }> = []
        for (let r = this.firstIndex; r < this.lastIndex; r++) { out.push({ row: this.rows[r], r }) }
        return out
    }
    get padTop (): number { return this.firstIndex * ROW_H }
    get padBottom (): number { return (this.rows.length - this.lastIndex) * ROW_H }
    get totalWidth (): number { return 48 + this.columns.reduce((s, c) => s + c.width, 0) }

    onScroll (): void {
        this._scrollTop = this.scroller.nativeElement.scrollTop
        this.cdr.markForCheck()
    }

    @HostListener('window:resize')
    private _measure (): void {
        this._viewportH = this.scroller?.nativeElement.clientHeight || 600
        this.cdr.markForCheck()
    }

    private _scrollIntoView (r: number): void {
        const el = this.scroller.nativeElement
        const headerH = ROW_H
        const top = r * ROW_H
        if (top < el.scrollTop) { el.scrollTop = top } else if (top + ROW_H > el.scrollTop + el.clientHeight - headerH) {
            el.scrollTop = top + ROW_H - el.clientHeight + headerH
        }
        this._scrollTop = el.scrollTop
    }

    // ── Selection ───────────────────────────────────────────────────────────

    get range (): CellRange {
        return normRange({ r0: this.anchor.r, c0: this.anchor.c, r1: this.active.r, c1: this.active.c })
    }

    inRange (r: number, c: number): boolean {
        const s = this.range
        return r >= s.r0 && r <= s.r1 && c >= s.c0 && c <= s.c1
    }

    isActive (r: number, c: number): boolean { return this.active.r === r && this.active.c === c }

    hasError (row: TableRow, col: TableColumn): boolean { return this._errorCells.has(`${row.id}|${col.key}`) }

    onCellDown (r: number, c: number, ev: MouseEvent): void {
        if (ev.button !== 0) { return }
        if (this.editing && (this.editing.r !== r || this.editing.c !== c)) { this.commitEdit() }
        if (this.editing) { return }
        this.active = { r, c }
        if (!ev.shiftKey) { this.anchor = { r, c } }
        this._dragging = true
        this.scroller.nativeElement.focus()
        ev.preventDefault()
        this.cdr.markForCheck()
    }

    onCellEnter (r: number, c: number): void {
        if (!this._dragging) { return }
        this.active = { r, c }
        this.cdr.markForCheck()
    }

    @HostListener('window:mouseup')
    onMouseUp (): void { this._dragging = false }

    selectColumn (c: number, ev: MouseEvent): void {
        if (!this.rows.length) { return }
        this.commitEdit()
        if (ev.shiftKey) {
            this.active = { r: this.rows.length - 1, c }
            this.anchor = { r: 0, c: this.anchor.c }
        } else {
            this.anchor = { r: 0, c }
            this.active = { r: this.rows.length - 1, c }
        }
        this.scroller.nativeElement.focus()
        this.cdr.markForCheck()
    }

    selectRow (r: number, ev: MouseEvent): void {
        this.commitEdit()
        this.active = { r, c: this.columns.length - 1 }
        if (!ev.shiftKey) { this.anchor = { r, c: 0 } } else { this.anchor = { r: this.anchor.r, c: 0 } }
        this.scroller.nativeElement.focus()
        ev.preventDefault()
        this.cdr.markForCheck()
    }

    selectAll (): void {
        if (!this.rows.length) { return }
        this.anchor = { r: 0, c: 0 }
        this.active = { r: this.rows.length - 1, c: this.columns.length - 1 }
        this.cdr.markForCheck()
    }

    get selectionLabel (): string {
        if (!this.rows.length) { return '' }
        const s = this.range
        const h = s.r1 - s.r0 + 1
        const w = s.c1 - s.c0 + 1
        return h * w === 1 ? `${this.columns[s.c0]?.label}` : `${h} row${h === 1 ? '' : 's'} × ${w} column${w === 1 ? '' : 's'}`
    }

    private _move (dr: number, dc: number, extend: boolean, jump = false): void {
        if (!this.rows.length) { return }
        let { r, c } = this.active
        if (jump) {
            if (dr) { r = dr < 0 ? 0 : this.rows.length - 1 }
            if (dc) { c = dc < 0 ? 0 : this.columns.length - 1 }
        } else {
            r = Math.max(0, Math.min(this.rows.length - 1, r + dr))
            c = Math.max(0, Math.min(this.columns.length - 1, c + dc))
        }
        this.active = { r, c }
        if (!extend) { this.anchor = { r, c } }
        this._scrollIntoView(r)
        this.cdr.markForCheck()
    }

    // ── Editing ─────────────────────────────────────────────────────────────

    startEdit (initial?: string): void {
        const { r, c } = this.active
        const col = this.columns[c]
        const row = this.rows[r]
        if (!col || !row) { return }
        if (!col.editable) {
            this.status = `${col.label} is read-only here`
            this.cdr.markForCheck()
            return
        }
        this.anchor = { r, c }
        this.editing = { r, c, text: initial ?? row.cells[col.key] ?? '' }
        this.cdr.markForCheck()
        setTimeout(() => {
            const input = this.scroller.nativeElement.querySelector<HTMLInputElement>('input.tt-editor')
            if (!input) { return }
            input.focus()
            if (initial === undefined) { input.select() } else { input.setSelectionRange(input.value.length, input.value.length) }
        })
    }

    commitEdit (): void {
        if (!this.editing) { return }
        const { r, c, text } = this.editing
        this.editing = null
        const row = this.rows[r]
        const col = this.columns[c]
        if (row && col && text !== (row.cells[col.key] ?? '')) {
            this._apply([{ rowId: row.id, col: col.key, text }], 'Edited')
        }
        this.cdr.markForCheck()
    }

    cancelEdit (): void {
        this.editing = null
        this.scroller.nativeElement.focus()
        this.cdr.markForCheck()
    }

    onEditorKey (ev: KeyboardEvent): void {
        ev.stopPropagation()
        if (ev.key === 'Escape') { ev.preventDefault(); this.cancelEdit(); return }
        if (ev.key === 'Enter') {
            ev.preventDefault()
            this.commitEdit()
            this._move(ev.shiftKey ? -1 : 1, 0, false)
            this.scroller.nativeElement.focus()
            return
        }
        if (ev.key === 'Tab') {
            ev.preventDefault()
            this.commitEdit()
            this._move(0, ev.shiftKey ? -1 : 1, false)
            this.scroller.nativeElement.focus()
        }
    }

    // ── Add / delete rows ───────────────────────────────────────────────────

    /** Rows covered by the current selection. */
    get selectedRows (): TableRow[] {
        if (!this.rows.length) { return [] }
        const s = this.range
        return this.rows.slice(s.r0, s.r1 + 1)
    }

    get canAddRow (): boolean {
        return this.entity === 'nodes' || (this.entity === 'ports' && !!this._targetNodeId())
    }

    get addRowLabel (): string {
        return this.entity === 'nodes' ? '+ Device' : this.entity === 'ports' ? '+ Interface' : '+ Link'
    }

    get addRowTitle (): string {
        if (this.entity === 'nodes') { return 'Add a device (Ctrl/Cmd+Enter)' }
        if (this.entity === 'ports') {
            const n = this.svc.topology.nodes.find(x => x.id === this._targetNodeId())
            return n ? `Add an interface to ${n.label}, named for its vendor (Ctrl/Cmd+Enter)` : 'Select an interface row (or a device on the canvas) first'
        }
        return 'Links need two endpoints — draw them on the canvas or paste cabling'
    }

    get deleteRowsTitle (): string {
        const n = this.selectedRows.length
        const what = this.entity === 'nodes' ? 'device' : this.entity === 'ports' ? 'interface' : 'link'
        const extra = this.entity === 'links' ? '' : ' and the links on them'
        return `Delete ${n} ${what}${n === 1 ? '' : 's'}${extra} (Ctrl/Cmd+Delete). Ctrl/Cmd+Z undoes.`
    }

    /** Interfaces tab: add to the device of the active row, else the only canvas-selected device. */
    private _targetNodeId (): string | undefined {
        return this.rows[this.active.r]?.nodeId ?? (this.selectedNodeIds.length === 1 ? this.selectedNodeIds[0] : undefined)
    }

    addRow (): void {
        if (this.entity === 'links' || !this.canAddRow) { return }
        this.commitEdit()
        const id = this.svc.addTableRow(this.entity, this._targetNodeId())
        if (!id) { return }
        // Clear filter/sort only if the new row would be hidden by them.
        let r = this.rows.findIndex(x => x.id === id)
        if (r < 0 && (this.filter || this.onlySelected)) {
            this.filter = ''
            this.onlySelected = false
            this.refilter()
            r = this.rows.findIndex(x => x.id === id)
        }
        if (r < 0) { return }
        const c = Math.max(0, this.columns.findIndex(col => col.editable))
        this.active = { r, c }
        this.anchor = { r, c }
        this.status = this.entity === 'nodes' ? 'Added a device — type its name' : 'Added an interface'
        this._scrollIntoView(r)
        this.scroller.nativeElement.focus()
        this.startEdit()
        this.cdr.markForCheck()
    }

    deleteRows (): void {
        const rows = this.selectedRows
        if (!rows.length) { return }
        this.commitEdit()
        const r = this.svc.deleteTableRows(this.entity, rows.map(x => x.id))
        if (!r.rows) { return }
        const what = this.entity === 'nodes' ? 'device' : this.entity === 'ports' ? 'interface' : 'link'
        this.status = `Deleted ${r.rows} ${what}${r.rows === 1 ? '' : 's'}` +
            (r.links ? ` and ${r.links} link${r.links === 1 ? '' : 's'}` : '') + ' — Ctrl/Cmd+Z to undo'
        const top = Math.min(this.range.r0, Math.max(0, this.rows.length - 1))
        this.active = { r: top, c: this.active.c }
        this.anchor = { ...this.active }
        this.cdr.markForCheck()
    }

    clearSelection (): void {
        const s = this.range
        const edits: CellEdit[] = []
        let ro = 0
        for (let r = s.r0; r <= s.r1; r++) {
            for (let c = s.c0; c <= s.c1; c++) {
                const col = this.columns[c]
                if (!col.editable) { ro++; continue }
                if ((this.rows[r].cells[col.key] ?? '') === '') { continue }
                edits.push({ rowId: this.rows[r].id, col: col.key, text: '' })
            }
        }
        if (!edits.length) {
            this.status = ro ? 'Nothing to clear (read-only cells are skipped)' : 'Nothing to clear'
            this.cdr.markForCheck()
            return
        }
        this._apply(edits, 'Cleared')
    }

    private _apply (edits: CellEdit[], verb: string, extra = ''): void {
        const plan = planCellEdits(this.svc.topology, this.entity, edits)
        this.svc.applyTableEdits(plan)
        this.errors = plan.errors
        this._errorCells = new Set(plan.errors.map(e => `${e.rowId}|${e.col}`))
        const parts = [`${verb} ${plan.changed} cell${plan.changed === 1 ? '' : 's'}`]
        if (plan.errors.length) { parts.push(`${plan.errors.length} rejected`) }
        if (extra) { parts.push(extra) }
        this.status = parts.join(' · ')
        this.cdr.markForCheck()
    }

    // ── Clipboard ───────────────────────────────────────────────────────────

    private _rangeGrid (s: CellRange, withHeader = false): string[][] {
        const grid: string[][] = []
        if (withHeader) { grid.push(this.columns.slice(s.c0, s.c1 + 1).map(c => c.label)) }
        for (let r = s.r0; r <= s.r1; r++) {
            const row = this.rows[r]
            grid.push(this.columns.slice(s.c0, s.c1 + 1).map(c => row.cells[c.key] ?? ''))
        }
        return grid
    }

    onCopy (ev: ClipboardEvent): void {
        if (this.editing) { return }
        ev.stopPropagation()
        if (!this.rows.length) { return }
        ev.preventDefault()
        const s = this.range
        ev.clipboardData?.setData('text/plain', toTsv(this._rangeGrid(s)))
        this.status = `Copied ${this.selectionLabel}`
        this.cdr.markForCheck()
    }

    onPaste (ev: ClipboardEvent): void {
        if (this.editing) { ev.stopPropagation(); return }
        ev.stopPropagation()
        ev.preventDefault()
        const text = ev.clipboardData?.getData('text/plain') ?? ''
        const grid = parseClipboard(text)
        if (!grid.length || !this.rows.length) { return }
        const p = planPaste(this.rows, this.columns, this.range, grid)
        const notes: string[] = []
        if (p.skippedReadOnly) { notes.push(`${p.skippedReadOnly} read-only skipped`) }
        if (p.clipped) { notes.push(`${p.clipped} past the edge ignored`) }
        if (!p.edits.length) {
            this.status = `Nothing pasted${notes.length ? ' · ' + notes.join(' · ') : ''}`
            this.cdr.markForCheck()
            return
        }
        this._apply(p.edits, 'Pasted', notes.join(' · '))
    }

    async copyAll (): Promise<void> {
        if (!this.rows.length) { return }
        const s = { r0: 0, r1: this.rows.length - 1, c0: 0, c1: this.columns.length - 1 }
        try {
            await navigator.clipboard.writeText(toTsv(this._rangeGrid(s, true)))
            this.status = `Copied ${this.rows.length} rows with headers — paste into Excel or Sheets`
        } catch {
            this.status = 'Clipboard not available'
        }
        this.cdr.markForCheck()
    }

    // ── Keyboard ────────────────────────────────────────────────────────────

    /** Swallow every key so the canvas (window:keydown) never sees them —
     *  otherwise Delete here would delete the selected devices. */
    onRootKey (ev: KeyboardEvent): void {
        ev.stopPropagation()
        if (ev.key === 'Escape' && !this.editing) { ev.preventDefault(); this.close() }
    }

    onGridKey (ev: KeyboardEvent): void {
        ev.stopPropagation()
        if (this.editing) { return }
        const mod = ev.metaKey || ev.ctrlKey
        const k = ev.key
        if (mod && k.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) { this.svc.redo() } else { this.svc.undo() } return }
        if (mod && k.toLowerCase() === 'y') { ev.preventDefault(); this.svc.redo(); return }
        if (mod && k.toLowerCase() === 'a') { ev.preventDefault(); this.selectAll(); return }
        if (mod && (k.toLowerCase() === 'c' || k.toLowerCase() === 'v' || k.toLowerCase() === 'x')) { return } // copy/paste events
        switch (k) {
            case 'ArrowUp': ev.preventDefault(); this._move(-1, 0, ev.shiftKey, mod); return
            case 'ArrowDown': ev.preventDefault(); this._move(1, 0, ev.shiftKey, mod); return
            case 'ArrowLeft': ev.preventDefault(); this._move(0, -1, ev.shiftKey, mod); return
            case 'ArrowRight': ev.preventDefault(); this._move(0, 1, ev.shiftKey, mod); return
            case 'Tab': ev.preventDefault(); this._move(0, ev.shiftKey ? -1 : 1, false); return
            case 'Home': ev.preventDefault(); this._move(0, -1, ev.shiftKey, true); return
            case 'End': ev.preventDefault(); this._move(0, 1, ev.shiftKey, true); return
            case 'PageDown': ev.preventDefault(); this._move(Math.floor(this._viewportH / ROW_H) - 1, 0, ev.shiftKey); return
            case 'PageUp': ev.preventDefault(); this._move(-(Math.floor(this._viewportH / ROW_H) - 1), 0, ev.shiftKey); return
            case 'Enter': case 'F2': ev.preventDefault(); if (mod && k === 'Enter') { this.addRow() } else { this.startEdit() } return
            case 'Delete': case 'Backspace': ev.preventDefault(); if (mod) { this.deleteRows() } else { this.clearSelection() } return
            case 'Escape': ev.preventDefault(); this.close(); return
        }
        if (k.length === 1 && !mod && !ev.altKey) {
            ev.preventDefault()
            this.startEdit(k)
        }
    }

    // ── Canvas hand-off ─────────────────────────────────────────────────────

    showOnCanvas (): void {
        if (!this.rows.length) { return }
        const s = this.range
        const picked = this.rows.slice(s.r0, s.r1 + 1)
        if (this.entity === 'links') {
            this.selectOnCanvas.emit({ nodeIds: [], linkIds: picked.map(r => r.linkId!).filter(Boolean) })
        } else {
            this.selectOnCanvas.emit({ nodeIds: [...new Set(picked.flatMap(r => r.nodeIds))], linkIds: [] })
        }
    }

    close (): void {
        this.commitEdit()
        this.closed.emit()
    }

    /** "leaf-1: Mgmt IP: not an IP address" — the row may be scrolled away. */
    errorText (e: CellError): string {
        const row = this._allRows.find(r => r.id === e.rowId)
        if (!row) { return e.message }
        const name = this.entity === 'nodes' ? row.cells.label
            : this.entity === 'ports' ? `${row.cells.device} ${row.cells.label}`
            : `${row.cells.aDevice}:${row.cells.aPort} ↔ ${row.cells.bDevice}:${row.cells.bPort}`
        return `${name} — ${e.message}`
    }

    trackRow (_: number, v: { row: TableRow }): string { return v.row.id }
    trackCol (_: number, c: TableColumn): string { return c.key }
}
