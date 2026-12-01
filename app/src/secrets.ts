// ═════════════════════════════════════════════════════════════════════════════
// Secrets at rest
//
// Passwords used to be written in plain text to netops-prefs.json (device
// inventory) and to every saved topology file. This module encrypts them
// with Electron's safeStorage (macOS Keychain / Windows DPAPI / libsecret),
// tagging ciphertext with ENC_PREFIX so plaintext from older files is still
// readable and gets encrypted on the next write.
//
// Ciphertext is bound to this OS user on this machine: a topology file
// copied elsewhere loses its passwords (they decrypt to null) instead of
// leaking them. Credential profiles are the intended way to re-supply them.
//
// The crypto backend is injected so the pure transforms are unit-testable
// without Electron.
// ═════════════════════════════════════════════════════════════════════════════

export const ENC_PREFIX = 'enc:v1:'

export interface SecretCipher {
    available (): boolean
    encrypt (plain: string): string    // returns base64
    decrypt (b64: string): string      // throws on failure
}

export function isEncrypted (v: unknown): v is string {
    return typeof v === 'string' && v.startsWith(ENC_PREFIX)
}

/** Encrypt one value. Empty / non-string / already-encrypted values pass
 *  through; when the OS keystore is unavailable the plaintext is kept
 *  (same as before this change) rather than losing the secret. */
export function encryptSecret (cipher: SecretCipher, value: unknown): unknown {
    if (typeof value !== 'string' || value === '' || isEncrypted(value)) { return value }
    if (!cipher.available()) { return value }
    return ENC_PREFIX + cipher.encrypt(value)
}

/** Decrypt one value. Plaintext passes through. Undecryptable ciphertext
 *  (other machine / other user / corrupted) becomes null. */
export function decryptSecret (cipher: SecretCipher, value: unknown): unknown {
    if (!isEncrypted(value)) { return value }
    try { return cipher.decrypt(value.slice(ENC_PREFIX.length)) } catch { return null }
}

/** Pref keys whose array items carry secret fields. */
export const SECRET_PREF_FIELDS: Record<string, string[]> = {
    'device-inventory': ['sshPassword'],
    'credential-profiles': ['password'],
}

function mapSecretFields (value: unknown, fields: string[], fn: (v: unknown) => unknown): unknown {
    if (!Array.isArray(value)) { return value }
    return value.map(item => {
        if (!item || typeof item !== 'object') { return item }
        let out: Record<string, unknown> | null = null
        for (const f of fields) {
            if (f in (item as object)) {
                const next = fn((item as any)[f])
                if (next !== (item as any)[f]) {
                    out = out ?? { ...(item as object) } as Record<string, unknown>
                    out[f] = next
                }
            }
        }
        return out ?? item
    })
}

/** Transform a pref value on its way to disk. */
export function encryptPrefValue (cipher: SecretCipher, key: string, value: unknown): unknown {
    const fields = SECRET_PREF_FIELDS[key]
    return fields ? mapSecretFields(value, fields, v => encryptSecret(cipher, v)) : value
}

/** Transform a pref value read from disk. `hadPlaintext` tells the caller
 *  to re-save so legacy plaintext gets encrypted. */
export function decryptPrefValue (cipher: SecretCipher, key: string, value: unknown): { value: unknown; hadPlaintext: boolean } {
    const fields = SECRET_PREF_FIELDS[key]
    if (!fields || !Array.isArray(value)) { return { value, hadPlaintext: false } }
    let hadPlaintext = false
    const out = mapSecretFields(value, fields, v => {
        if (typeof v === 'string' && v !== '' && !isEncrypted(v)) { hadPlaintext = true }
        return decryptSecret(cipher, v)
    })
    return { value: out, hadPlaintext: hadPlaintext && cipher.available() }
}

/** Secret-bearing property names in arbitrary JSON documents (inventory
 *  sidecar files). Mirrors renderer/src/services/topology-secrets.ts. */
export const SECRET_KEYS = new Set([
    'sshPassword', 'bastionPassword',
    'snmpCommunity', 'snmpAuthPassword', 'snmpPrivPassword',
    'community', 'v3AuthPassword', 'v3PrivPassword',
    'password', 'sharedSecret',
])

/** Apply `fn` to every string under a SECRET_KEYS property, in place. */
export function mapSecretsDeep (value: unknown, fn: (v: string) => unknown, depth = 0): void {
    if (!value || typeof value !== 'object' || depth > 12) { return }
    if (Array.isArray(value)) { value.forEach(v => mapSecretsDeep(v, fn, depth + 1)); return }
    const obj = value as Record<string, unknown>
    for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
            if (v !== '' && SECRET_KEYS.has(k)) {
                const next = fn(v)
                if (next === null || next === undefined) { delete obj[k] } else { obj[k] = next }
            }
        } else if (v && typeof v === 'object') {
            mapSecretsDeep(v, fn, depth + 1)
        }
    }
}

/** Encrypt secrets inside a JSON document string. Non-JSON passes through. */
export function encryptJsonDocument (cipher: SecretCipher, json: string): string {
    let doc: unknown
    try { doc = JSON.parse(json) } catch { return json }
    if (!cipher.available()) { return json }
    mapSecretsDeep(doc, v => encryptSecret(cipher, v))
    return JSON.stringify(doc, null, 2)
}

/** Decrypt secrets inside a JSON document string; undecryptable ones are dropped. */
export function decryptJsonDocument (cipher: SecretCipher, json: string): string {
    if (!json.includes(ENC_PREFIX)) { return json }
    let doc: unknown
    try { doc = JSON.parse(json) } catch { return json }
    mapSecretsDeep(doc, v => decryptSecret(cipher, v))
    return JSON.stringify(doc, null, 2)
}
