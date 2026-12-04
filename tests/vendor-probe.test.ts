import { detectVendorBatched, detectVendorWithProbes, orderProbes } from '../renderer/src/services/vendor-probe'

const JUNOS = 'Hostname: san-q5240-11\nModel: qfx5240-64od\nJunos: 23.4R2-S3.9-EVO\nJUNOS OS Evolved'
const handshake = () => { throw new Error('SSH connection failed: Timed out while waiting for handshake') }
const shell = (cmd: string) => `sh: line 1: ${cmd.split(' ')[0]}: command not found`

/** run() driven by a script: per command, a list of outcomes consumed in order. */
function scripted (script: Record<string, Array<string | (() => never)>>) {
    const calls: string[] = []
    const run = async (cmd: string) => {
        calls.push(cmd)
        const q = script[cmd]
        const next = q?.length ? q.shift()! : shell(cmd)
        if (typeof next === 'function') { next() }
        return next as string
    }
    return { run, calls }
}

const fast = { retryDelayMs: 0 }

describe('vendor probe', () => {
    it('retries a handshake timeout and detects Junos from the shell (the QFX5240 root-login case)', async () => {
        const { run, calls } = scripted({
            'show version': [handshake, shell('show')],
            'cli -c "show version"': [handshake, JUNOS],
        })
        const r = await detectVendorWithProbes(run, 'san-q5240-11', 'Juniper', fast)
        expect(r.vendor).toBe('juniper-crpd')
        expect(r.unixShell).toBe(true)
        expect(calls).toEqual(['show version', 'show version', 'cli -c "show version"', 'cli -c "show version"'])
    })

    it('in a Unix shell, skips other vendors and retries a wrapper that failed to connect', async () => {
        const { run, calls } = scripted({
            'show version': [handshake, handshake, handshake],
            'cli -c "show version"': [handshake, handshake, handshake, JUNOS],
            'FastCli -p 15 -c "show version"': [shell('FastCli')],
        })
        const r = await detectVendorWithProbes(run, 'h', undefined, fast)
        expect(r.vendor).toBe('juniper-crpd')
        expect(r.unixShell).toBe(true)
        expect(calls).not.toContain('display version')
        expect(calls).not.toContain('get system status')
    })

    it('reports a transient failure when the handshake never succeeds', async () => {
        const { run } = scripted(Object.fromEntries(
            ['show version', 'cli -c "show version"', 'FastCli -p 15 -c "show version"', 'sr_cli "show version"',
                'display version', '/system resource print', 'get system status', 'show system info']
                .map(c => [c, [handshake, handshake, handshake]]),
        ))
        const r = await detectVendorWithProbes(run, 'h', 'Juniper', fast)
        expect(r.vendor).toBe('')
        expect(r.transientFail).toBe(true)
        expect(r.fatal).toBeUndefined()
    })

    it('stops at the first fatal error', async () => {
        const { run, calls } = scripted({ 'show version': [() => { throw new Error('All configured authentication methods failed') }] })
        const r = await detectVendorWithProbes(run, 'h', undefined, fast)
        expect(r.fatal).toBe('SSH auth failed')
        expect(calls).toHaveLength(1)
    })

    it('puts the hinted vendor\'s commands first', () => {
        expect(orderProbes('Nokia').slice(0, 2)).toEqual(['sr_cli "show version"', 'show version'])
        expect(orderProbes('Huawei')[0]).toBe('display version')
        expect(orderProbes(undefined)[0]).toBe('show version')
        expect(new Set(orderProbes('Juniper')).size).toBe(8)
    })
})

describe('batched vendor probe (one SSH connection per device)', () => {
    const answer = (cmd: string) =>
        cmd === 'cli -c "show version"' ? { ok: true, output: JUNOS } : { ok: true, output: shell(cmd) }

    it('sends every probe in one call and detects Junos from a shell login', async () => {
        const calls: string[][] = []
        const r = await detectVendorBatched(async (cmds) => { calls.push(cmds); return cmds.map(answer) }, 'h', 'Juniper', fast)
        expect(calls).toHaveLength(1)
        expect(calls[0]).toHaveLength(8)
        expect(r.vendor).toBe('juniper-crpd')
        expect(r.unixShell).toBe(true)
    })

    it('retries the connection on a handshake timeout, then succeeds', async () => {
        let n = 0
        const r = await detectVendorBatched(async (cmds) => {
            if (n++ < 2) { throw new Error('SSH connection failed: Timed out while waiting for handshake') }
            return cmds.map(answer)
        }, 'h', 'Juniper', fast)
        expect(n).toBe(3)
        expect(r.vendor).toBe('juniper-crpd')
        expect(r.attempts.filter(a => !a.ok && a.cmd.startsWith('(connect'))).toHaveLength(2)
    })

    it('reports transientFail when the handshake never succeeds', async () => {
        const r = await detectVendorBatched(async () => { throw new Error('Timed out while waiting for handshake') }, 'h', undefined, fast)
        expect(r.vendor).toBe('')
        expect(r.transientFail).toBe(true)
    })

    it('stops at once on an auth failure', async () => {
        let n = 0
        const r = await detectVendorBatched(async () => { n++; throw new Error('All configured authentication methods failed') }, 'h', undefined, fast)
        expect(n).toBe(1)
        expect(r.fatal).toBe('SSH auth failed')
    })

    it('a missing result (session ended early) counts as a failed command, not a crash', async () => {
        const r = await detectVendorBatched(async () => [{ ok: true, output: shell('show') }], 'h', 'Juniper', fast)
        expect(r.vendor).toBe('')
        expect(r.unixShell).toBe(true)
    })
})
