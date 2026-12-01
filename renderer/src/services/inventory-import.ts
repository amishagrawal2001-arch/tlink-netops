// ═════════════════════════════════════════════════════════════════════════════
// Inventory import / merge / bulk edit
//
// Pure helpers behind the Device Mapper's Import and bulk-edit actions.
//
// Import modes:
//   'add'    — previous behaviour: new devices are added, rows that match an
//              existing device (hostname or mgmt IP) are skipped.
//   'upsert' — rows that match an existing device UPDATE it: every non-empty
//              cell overwrites, empty cells leave the field alone. Lets an
//              operator export, fix 200 rows in a spreadsheet, re-import.
// A row is matched by hostname first, then by mgmt IP. A row whose hostname
// matches one device but whose IP belongs to a DIFFERENT device is a
// conflict and is skipped — applying it would leave two devices on one IP.
// ═════════════════════════════════════════════════════════════════════════════

export interface InventoryRow {
    hostname: string
    mgmtIp: string
    vendor: string
    model: string
    sshUsername: string
    sshPassword: string
}

/** Minimal shape of a stored inventory device (the Device Mapper's
 *  ExtendedDevice has more fields; they're carried through untouched). */
export interface InventoryDeviceLike {
    hostname: string
    mgmtIp: string
    vendor?: string
    model?: string
    sshUsername?: string
    sshPassword?: string
    interfaces?: string[]
}

export type ImportMode = 'add' | 'upsert'

export interface MergeResult<T> {
    devices: T[]
    added: number
    updated: number
    unchanged: number
    skippedDup: number
    skippedInvalid: number
    conflicts: string[]
    /** Mgmt IP changes on existing devices — callers cascade these into
     *  mappings that key on IP. */
    ipChanges: Array<{ hostname: string; oldIp: string; newIp: string }>
}

const key = (s?: string | null): string => (s ?? '').trim().toLowerCase()

// ─── Parsing ──────────────────────────────────────────────────────────────────

/** RFC-4180 quote-aware CSV row splitter. */
export function splitCsvRow (line: string): string[] {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (inQuotes) {
            if (ch === '"') {
                if (line[i + 1] === '"') { cur += '"'; i++ } else { inQuotes = false }
            } else { cur += ch }
        } else if (ch === ',') { out.push(cur); cur = '' }
        else if (ch === '"' && cur === '') { inQuotes = true }
        else { cur += ch }
    }
    out.push(cur)
    return out.map(s => s.trim())
}

export function parseInventoryCsv (content: string): InventoryRow[] {
    const lines = content.split(/\r?\n/).map(l => l.trim()).filter(l => l)
    if (lines.length < 2) { return [] }
    const header = splitCsvRow(lines[0]).map(h => h.toLowerCase())
    const find = (exact: string[], loose?: (h: string) => boolean): number => {
        const i = header.findIndex(h => exact.includes(h))
        return i >= 0 || !loose ? i : header.findIndex(loose)
    }
    const hostIdx = find(['hostname'], h => h.includes('hostname') || h === 'name' || h === 'host' || h === 'device_name')
    const ipIdx = find(['mgmtip', 'mgmt_ip', 'management_ip'], h => h === 'ip' || h === 'address' || h === 'ip_address')
    const vendorIdx = find(['vendor', 'platform', 'manufacturer'])
    const modelIdx = find(['model', 'hardware', 'device_type'])
    const userIdx = find(['sshusername', 'ssh_username', 'username'])
    const passIdx = find(['sshpassword', 'ssh_password', 'password'])
    const col = (cols: string[], i: number, fallback?: number): string =>
        i >= 0 ? cols[i] ?? '' : (fallback !== undefined ? cols[fallback] ?? '' : '')

    const rows: InventoryRow[] = []
    for (let i = 1; i < lines.length; i++) {
        const cols = splitCsvRow(lines[i])
        if (!cols.some(c => c)) { continue }
        rows.push({
            hostname: col(cols, hostIdx, 0),
            mgmtIp: col(cols, ipIdx, 1),
            vendor: col(cols, vendorIdx),
            model: col(cols, modelIdx),
            sshUsername: col(cols, userIdx),
            sshPassword: col(cols, passIdx),
        })
    }
    return rows
}

export function parseInventoryJson (content: string): InventoryRow[] {
    const data = JSON.parse(content)
    const list = Array.isArray(data) ? data : data.devices ?? data.hosts ?? [data]
    return (list as any[]).map(d => ({
        hostname: String(d.hostname ?? d.name ?? d.host ?? ''),
        mgmtIp: String(d.mgmtIp ?? d.ip ?? d.management_ip ?? d.address ?? ''),
        vendor: String(d.vendor ?? d.platform ?? d.os ?? ''),
        model: String(d.model ?? d.hardware ?? ''),
        sshUsername: String(d.sshUsername ?? d.ssh_username ?? d.username ?? ''),
        sshPassword: String(d.sshPassword ?? d.ssh_password ?? d.password ?? ''),
    }))
}

// ─── Merge ────────────────────────────────────────────────────────────────────

const UPDATABLE: Array<keyof InventoryRow> = ['mgmtIp', 'vendor', 'model', 'sshUsername', 'sshPassword']

export function mergeInventory<T extends InventoryDeviceLike> (
    existing: T[],
    incoming: InventoryRow[],
    mode: ImportMode,
    isValidIp: (ip: string) => boolean,
): MergeResult<T> {
    const devices = [...existing]
    const byHost = new Map<string, number>()
    const byIp = new Map<string, number>()
    const reindex = (i: number): void => {
        const d = devices[i]
        if (key(d.hostname)) { byHost.set(key(d.hostname), i) }
        if (key(d.mgmtIp)) { byIp.set(key(d.mgmtIp), i) }
    }
    devices.forEach((_, i) => reindex(i))

    const r: MergeResult<T> = { devices, added: 0, updated: 0, unchanged: 0, skippedDup: 0, skippedInvalid: 0, conflicts: [], ipChanges: [] }
    const seenInFile = new Set<string>()

    for (const raw of incoming) {
        const row: InventoryRow = {
            hostname: (raw.hostname ?? '').trim(),
            mgmtIp: (raw.mgmtIp ?? '').trim(),
            vendor: (raw.vendor ?? '').trim(),
            model: (raw.model ?? '').trim(),
            sshUsername: (raw.sshUsername ?? '').trim(),
            sshPassword: raw.sshPassword ?? '',
        }
        if (!row.hostname && !row.mgmtIp) { r.skippedInvalid++; continue }
        if (row.mgmtIp && !isValidIp(row.mgmtIp)) { r.skippedInvalid++; continue }
        const fileKey = key(row.hostname) || `ip:${key(row.mgmtIp)}`
        if (seenInFile.has(fileKey)) { r.skippedDup++; continue }   // repeated row in the same file
        seenInFile.add(fileKey)

        const hIdx = row.hostname ? byHost.get(key(row.hostname)) : undefined
        const iIdx = row.mgmtIp ? byIp.get(key(row.mgmtIp)) : undefined

        if (hIdx === undefined && iIdx === undefined) {
            const dev = {
                hostname: row.hostname, mgmtIp: row.mgmtIp, vendor: row.vendor, model: row.model,
                interfaces: [], sshUsername: row.sshUsername, sshPassword: row.sshPassword,
            } as unknown as T
            devices.push(dev)
            reindex(devices.length - 1)
            r.added++
            continue
        }

        if (mode === 'add') { r.skippedDup++; continue }

        if (hIdx !== undefined && iIdx !== undefined && hIdx !== iIdx) {
            r.conflicts.push(`${row.hostname}: IP ${row.mgmtIp} already belongs to ${devices[iIdx].hostname}`)
            continue
        }
        // Matched only by IP but the row names a different host → that's a
        // rename, which import doesn't do (mappings key on hostname).
        if (hIdx === undefined && row.hostname && key(devices[iIdx!].hostname) && key(devices[iIdx!].hostname) !== key(row.hostname)) {
            r.conflicts.push(`${row.hostname}: IP ${row.mgmtIp} is ${devices[iIdx!].hostname} in inventory (rename it there first)`)
            continue
        }

        const idx = (hIdx ?? iIdx)!
        const cur = devices[idx]
        const next: any = { ...cur }
        let changed = false
        for (const f of UPDATABLE) {
            const v = row[f]
            if (v && (cur as any)[f] !== v) { next[f] = v; changed = true }
        }
        if (!changed) { r.unchanged++; continue }
        if (next.mgmtIp !== cur.mgmtIp) {
            r.ipChanges.push({ hostname: cur.hostname, oldIp: cur.mgmtIp, newIp: next.mgmtIp })
            if (key(cur.mgmtIp)) { byIp.delete(key(cur.mgmtIp)) }
        }
        devices[idx] = next as T
        reindex(idx)
        r.updated++
    }
    return r
}

// ─── Bulk edit ────────────────────────────────────────────────────────────────

export interface InventoryBulkChanges {
    vendor?: string
    model?: string
    sshUsername?: string
    /** undefined = leave; '' = clear */
    sshPassword?: string
    /** Clear both username and password so profiles/defaults apply. */
    clearLogin?: boolean
}

/** Apply the same changes to every device whose hostname key is selected.
 *  Returns a new array and how many rows actually changed. */
export function bulkEditInventory<T extends InventoryDeviceLike> (
    devices: T[], selectedHostKeys: Set<string>, ch: InventoryBulkChanges,
): { devices: T[]; changed: number } {
    let changed = 0
    const out = devices.map(d => {
        if (!selectedHostKeys.has(key(d.hostname))) { return d }
        const next: any = { ...d }
        if (ch.vendor !== undefined) { next.vendor = ch.vendor }
        if (ch.model !== undefined) { next.model = ch.model }
        if (ch.clearLogin) {
            delete next.sshUsername
            delete next.sshPassword
        } else {
            if (ch.sshUsername !== undefined) { next.sshUsername = ch.sshUsername }
            if (ch.sshPassword !== undefined) { next.sshPassword = ch.sshPassword }
        }
        const diff = (['vendor', 'model', 'sshUsername', 'sshPassword'] as const).some(f => (d as any)[f] !== next[f])
        if (diff) { changed++ }
        return diff ? next as T : d
    })
    return { devices: out, changed }
}
