/**
 * Vendor detection over SSH, kept free of Angular so it can be unit-tested.
 *
 * Each probe command opens its own SSH session, so the order matters and
 * transient connect failures must not be mistaken for "wrong command".
 */
import { detectVendorFromOutput } from './vendor-output-parser'

export interface ProbeAttempt {
    host: string
    cmd: string
    ok: boolean
    chars: number
    preview: string
    err?: string
}

export interface DetectResult {
    /** Matched vendor key ('' when nothing matched). */
    vendor: string
    /** Raw output of the probe that matched. */
    output: string
    /** Every SSH attempt, retries included, in order. */
    attempts: ProbeAttempt[]
    /** Set when probing stopped on an error no other command can fix. */
    fatal?: string
    /** A probe still failed with a handshake/reset error after its retries. */
    transientFail: boolean
    /** Login landed in a Unix shell (bash/sh), not the vendor CLI. */
    unixShell: boolean
}

export const PROBE_COMMANDS = [
    'show version',                        // Cisco, Arista EOS CLI, Junos CLI
    'cli -c "show version"',               // Juniper from a shell (root SSH, cRPD, Junos Evolved)
    'FastCli -p 15 -c "show version"',     // Arista cEOS from bash
    'sr_cli "show version"',               // Nokia SR Linux from bash
    'display version',                     // Huawei VRP
    '/system resource print',              // MikroTik RouterOS
    'get system status',                   // Fortinet FortiGate
    'show system info',                    // Palo Alto PAN-OS
]

/** Commands that only make sense from a Unix shell. */
const SHELL_WRAPPED = new Set([
    'cli -c "show version"',
    'FastCli -p 15 -c "show version"',
    'sr_cli "show version"',
])

/** Commands to try first for a vendor already named in the inventory. */
const HINT_FIRST: Array<[RegExp, string[]]> = [
    [/juniper|junos|qfx|mx|ex\d|ptx|srx|crpd/i, ['show version', 'cli -c "show version"']],
    [/arista|eos/i,                              ['show version', 'FastCli -p 15 -c "show version"']],
    [/nokia|sr.?linux|srl/i,                     ['sr_cli "show version"', 'show version']],
    [/huawei|vrp/i,                              ['display version']],
    [/mikrotik|routeros/i,                       ['/system resource print']],
    [/forti/i,                                   ['get system status']],
    [/palo|pan-?os/i,                            ['show system info']],
]

/** No other probe command will get past these. */
const FATAL_ERR = /ENOTFOUND|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|Authentication failed|auth.*fail|Host key|Permission denied|client-side timeout|backend did not return/i

/**
 * Worth retrying the same command: sshd dropped or stalled the handshake.
 * Seen on QFX5240 / Junos Evolved when several sessions open back to back
 * (sshd MaxStartups / connection rate limiting).
 */
export const TRANSIENT_ERR = /waiting for handshake|ECONNRESET|Connection lost before handshake|socket hang up|kex_exchange_identification|Connection reset/i

const SHELL_ERR = /command not found|no such file or directory|syntax error near unexpected/i

export function orderProbes (vendorHint?: string): string[] {
    const hint = (vendorHint ?? '').trim()
    if (!hint) { return [...PROBE_COMMANDS] }
    const first = HINT_FIRST.find(([re]) => re.test(hint))?.[1] ?? []
    return [...first, ...PROBE_COMMANDS.filter(c => !first.includes(c))]
}

function fatalKind (msg: string): string {
    return /ENOTFOUND/i.test(msg) ? 'DNS lookup failed'
        : /EHOSTUNREACH|ENETUNREACH/i.test(msg) ? 'host unreachable'
        : /ECONNREFUSED/i.test(msg) ? 'SSH refused'
        : /client-side timeout|backend did not return/i.test(msg) ? 'connection hung (no response within deadline)'
        : /ETIMEDOUT/i.test(msg) ? 'connection timed out'
        : /Authentication|auth|Permission/i.test(msg) ? 'SSH auth failed'
        : /Host key/i.test(msg) ? 'SSH host-key mismatch'
        : 'connection failed'
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export async function detectVendorWithProbes (
    run: (cmd: string) => Promise<string>,
    host: string,
    vendorHint?: string,
    opts: { retries?: number; retryDelayMs?: number } = {},
): Promise<DetectResult> {
    const retries = opts.retries ?? 2
    const retryDelayMs = opts.retryDelayMs ?? 1500
    const attempts: ProbeAttempt[] = []
    let queue = orderProbes(vendorHint)
    let unixShell = false
    let transientFail = false
    const answered = new Set<string>()

    while (queue.length) {
        const cmd = queue.shift()!
        let output: string | null = null
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                output = await run(cmd)
                break
            } catch (err) {
                const msg = (err as Error)?.message ?? String(err)
                attempts.push({ host, cmd, ok: false, chars: 0, preview: '', err: msg })
                if (FATAL_ERR.test(msg)) {
                    return { vendor: '', output: '', attempts, fatal: fatalKind(msg), transientFail, unixShell }
                }
                if (!TRANSIENT_ERR.test(msg)) { break }
                if (attempt === retries) { transientFail = true; break }
                await sleep(retryDelayMs * (attempt + 1))
            }
        }
        if (output === null) { continue }
        answered.add(cmd)

        const trimmed = output.trim()
        attempts.push({ host, cmd, ok: true, chars: trimmed.length, preview: trimmed.slice(0, 400).replace(/\s+/g, ' ') })
        if (!trimmed) { continue }

        if (SHELL_ERR.test(trimmed)) {
            // We're in bash/sh. Only the shell wrappers can work from here;
            // the other vendors' CLI commands would each burn an SSH session
            // to print "command not found".
            // A wrapper that failed to connect earlier gets another go.
            if (!unixShell) {
                unixShell = true
                const order = orderProbes(vendorHint)
                queue = order.filter(c => SHELL_WRAPPED.has(c) && !answered.has(c))
            }
            continue
        }

        const vendor = detectVendorFromOutput(output)
        if (!vendor) { continue }
        // A match through a shell wrapper means every later command (LLDP,
        // config load) must be wrapped too — return the wrapped variant.
        if (cmd.startsWith('cli -c') && vendor === 'juniper') {
            return { vendor: 'juniper-crpd', output, attempts, transientFail, unixShell }
        }
        if (cmd.startsWith('FastCli') && vendor === 'arista') {
            return { vendor: 'arista-ceos', output, attempts, transientFail, unixShell }
        }
        return { vendor, output, attempts, transientFail, unixShell }
    }
    return { vendor: '', output: '', attempts, transientFail, unixShell }
}
