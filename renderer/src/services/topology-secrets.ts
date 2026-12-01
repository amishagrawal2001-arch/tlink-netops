// ═════════════════════════════════════════════════════════════════════════════
// Topology file secrets
//
// Saved topology files used to carry SSH / bastion / SNMP / AAA secrets in
// plain text. On export every secret-named string under `nodes[]` and the
// `staging` blocks is encrypted through the main process (Electron
// safeStorage, `enc:v1:` prefix); on import it is decrypted. Ciphertext only
// opens on the machine + OS user that wrote it, so a shared file arrives
// without passwords — credential profiles fill them back in.
//
// Outside Electron (unit tests, browser preview) there is no bridge: export
// writes plaintext as before, and import drops any `enc:v1:` values rather
// than using ciphertext as a password.
// ═════════════════════════════════════════════════════════════════════════════

export const ENC_PREFIX = 'enc:v1:'

/** Property names treated as secrets wherever they appear in the walked
 *  subtrees. Kept to unambiguous names — no generic 'key' / 'token'. */
export const SECRET_KEYS = new Set([
    'sshPassword', 'bastionPassword',
    'snmpCommunity', 'snmpAuthPassword', 'snmpPrivPassword',
    'community', 'v3AuthPassword', 'v3PrivPassword',
    'password', 'sharedSecret',
])

export interface SecretsBridge {
    encrypt (values: unknown[]): unknown[]
    decrypt (values: unknown[]): unknown[]
}

export function getSecretsBridge (): SecretsBridge | null {
    const api = typeof window !== 'undefined' ? (window as any).netopsAPI : undefined
    if (!api?.secretsEncrypt || !api?.secretsDecrypt) { return null }
    return {
        encrypt: (v) => api.secretsEncrypt(v),
        decrypt: (v) => api.secretsDecrypt(v),
    }
}

type Slot = { obj: Record<string, unknown>; key: string }

function collect (node: unknown, out: Slot[], depth = 0): void {
    if (!node || typeof node !== 'object' || depth > 8) { return }
    if (Array.isArray(node)) { node.forEach(n => collect(n, out, depth + 1)); return }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (typeof v === 'string') {
            if (v !== '' && SECRET_KEYS.has(k)) { out.push({ obj: node as Record<string, unknown>, key: k }) }
        } else if (v && typeof v === 'object' && k !== 'ports' && k !== 'startupConfig') {
            collect(v, out, depth + 1)
        }
    }
}

/** Slots holding secrets: every node (incl. node.staging) + topology.staging. */
function secretSlots (topo: { nodes?: unknown[]; staging?: unknown }): Slot[] {
    const slots: Slot[] = []
    for (const n of topo.nodes ?? []) { collect(n, slots) }
    collect(topo.staging, slots)
    return slots
}

/** Encrypt secrets IN PLACE on a disposable copy. Returns how many fields were sent. */
export function encryptTopologySecrets (topo: { nodes?: unknown[]; staging?: unknown }, bridge: SecretsBridge | null): number {
    if (!bridge) { return 0 }
    const slots = secretSlots(topo).filter(s => !(s.obj[s.key] as string).startsWith(ENC_PREFIX))
    if (!slots.length) { return 0 }
    const enc = bridge.encrypt(slots.map(s => s.obj[s.key]))
    slots.forEach((s, i) => { s.obj[s.key] = enc[i] })
    return slots.length
}

/**
 * Decrypt secrets IN PLACE on a freshly-parsed topology. Returns the number
 * of encrypted fields that could NOT be opened (other machine/user, or no
 * bridge) — those are removed so they are never used as passwords.
 */
export function decryptTopologySecrets (topo: { nodes?: unknown[]; staging?: unknown }, bridge: SecretsBridge | null): number {
    const slots = secretSlots(topo).filter(s => (s.obj[s.key] as string).startsWith(ENC_PREFIX))
    if (!slots.length) { return 0 }
    const dec = bridge ? bridge.decrypt(slots.map(s => s.obj[s.key])) : slots.map(() => null)
    let lost = 0
    slots.forEach((s, i) => {
        const v = dec[i]
        if (typeof v === 'string' && !v.startsWith(ENC_PREFIX)) {
            s.obj[s.key] = v
        } else {
            delete s.obj[s.key]
            lost++
        }
    })
    return lost
}
