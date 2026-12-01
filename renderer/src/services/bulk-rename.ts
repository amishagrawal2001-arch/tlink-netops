// ═════════════════════════════════════════════════════════════════════════════
// Bulk rename — hostname patterns and find/replace across many nodes
//
// Pattern tokens:
//   {n}      running number (start / step configurable)
//   {n:3}    running number zero-padded to 3 digits  → 001, 002 …
//   {old}    the node's current name
//   {role}   effective role (explicit or inferred from the old name)
//   {vendor} vendor, lower-case
// Order the numbers follow: natural name order, or on-canvas reading order
// (top row first, left → right) — handy for "spines left to right".
// ═════════════════════════════════════════════════════════════════════════════

import type { TopologyNode } from '../api/interfaces'
import { effectiveRole } from './node-query'

export type RenameOrder = 'name' | 'position'

export interface RenameSpec {
    mode: 'pattern' | 'replace'
    // pattern mode
    pattern?: string
    start?: number
    step?: number
    order?: RenameOrder
    // replace mode
    find?: string
    replaceWith?: string
    regex?: boolean
    caseSensitive?: boolean
}

export interface RenameRow {
    id: string
    old: string
    next: string
    /** Blocks the rename (empty / duplicate / collides with another node). */
    conflict?: string
    /** Allowed but worth a look (characters most NOS reject in a hostname). */
    warning?: string
}

export interface RenamePlan {
    rows: RenameRow[]
    error?: string
    changed: number
    conflicts: number
}

const byName = (a: TopologyNode, b: TopologyNode): number =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })

/** Reading order: group into rows by y (within half a node height), then x. */
function byPosition (nodes: TopologyNode[]): TopologyNode[] {
    const sorted = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x)
    const rows: TopologyNode[][] = []
    for (const n of sorted) {
        const row = rows[rows.length - 1]
        if (row && Math.abs(n.y - row[0].y) <= 45) { row.push(n) } else { rows.push([n]) }
    }
    return rows.flatMap(r => r.sort((a, b) => a.x - b.x))
}

export function orderForRename (nodes: TopologyNode[], order: RenameOrder = 'name'): TopologyNode[] {
    return order === 'position' ? byPosition(nodes) : [...nodes].sort(byName)
}

const HOSTNAME_OK = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function applyPattern (pattern: string, node: TopologyNode, num: number): string {
    return pattern.replace(/\{(n(?::(\d{1,2}))?|old|role|vendor)\}/g, (_m, tok: string, pad?: string) => {
        if (tok.startsWith('n')) { return pad ? String(num).padStart(Number(pad), '0') : String(num) }
        if (tok === 'old') { return node.label }
        if (tok === 'role') { return effectiveRole(node) }
        return (node.vendor ?? '').trim().toLowerCase()
    })
}

/**
 * Compute old → new names for `selected` without changing anything.
 * `all` is the whole topology, used to detect collisions with nodes that
 * are not being renamed.
 */
export function planRename (selected: TopologyNode[], all: TopologyNode[], spec: RenameSpec): RenamePlan {
    let ordered = orderForRename(selected, spec.order)
    let compute: (n: TopologyNode, i: number) => string

    if (spec.mode === 'pattern') {
        const pattern = spec.pattern ?? ''
        if (!pattern.trim()) { return { rows: [], error: 'Enter a name pattern, e.g. dc1-leaf-{n:2}', changed: 0, conflicts: 0 } }
        if (selected.length > 1 && !/\{n(?::\d{1,2})?\}|\{old\}/.test(pattern)) {
            return { rows: [], error: 'Pattern needs {n} or {old}, otherwise every device gets the same name', changed: 0, conflicts: 0 }
        }
        const start = Number.isFinite(spec.start) ? spec.start! : 1
        const step = Number.isFinite(spec.step) && spec.step !== 0 ? spec.step! : 1
        compute = (n, i) => applyPattern(pattern, n, start + i * step).trim()
    } else {
        const find = spec.find ?? ''
        if (!find) { return { rows: [], error: 'Enter the text to find', changed: 0, conflicts: 0 } }
        let rx: RegExp
        try {
            rx = spec.regex
                ? new RegExp(find, spec.caseSensitive ? 'g' : 'gi')
                : new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), spec.caseSensitive ? 'g' : 'gi')
        } catch (e) {
            return { rows: [], error: `Invalid regex: ${(e as Error).message}`, changed: 0, conflicts: 0 }
        }
        const rep = spec.replaceWith ?? ''
        compute = (n) => n.label.replace(rx, rep).trim()
        ordered = [...selected].sort(byName)
    }

    const selectedIds = new Set(selected.map(n => n.id))
    const others = new Set(all.filter(n => !selectedIds.has(n.id)).map(n => n.label.toLowerCase()))
    const rows: RenameRow[] = ordered.map((n, i) => ({ id: n.id, old: n.label, next: compute(n, i) }))

    const counts = new Map<string, number>()
    for (const r of rows) { counts.set(r.next.toLowerCase(), (counts.get(r.next.toLowerCase()) ?? 0) + 1) }
    let conflicts = 0
    for (const r of rows) {
        const k = r.next.toLowerCase()
        if (!r.next) { r.conflict = 'empty name' }
        else if ((counts.get(k) ?? 0) > 1) { r.conflict = 'duplicate in this rename' }
        else if (others.has(k)) { r.conflict = 'another device already has this name' }
        else if (!HOSTNAME_OK.test(r.next)) { r.warning = 'not a valid hostname on most network OSes' }
        if (r.conflict) { conflicts++ }
    }
    return { rows, changed: rows.filter(r => r.next !== r.old).length, conflicts }
}
