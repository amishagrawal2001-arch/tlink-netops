// Inventory discovery against a local fake QFX5240: root login lands in a
// shell (only `cli -c "…"` works) and, like sshd MaxStartups, it drops
// connections beyond 3 in flight. Every device must still be discovered.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

function fakeSwitch (limit) {
    const { Server, utils } = require('ssh2')
    const JUNOS = 'Hostname: qfx\nModel: qfx5240-64od\nJunos: 23.4R2-S3.9-EVO\nJUNOS OS Evolved\n'
    const stats = { conns: 0, dropped: 0 }
    let inFlight = 0
    const srv = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
        stats.conns++
        if (inFlight >= limit) { stats.dropped++; client.end(); return }
        inFlight++
        let held = true
        const release = () => { if (held) { held = false; inFlight-- } }
        client.on('authentication', ctx => {
            if (ctx.method === 'password' && ctx.username === 'root' && ctx.password === 'pw') { release(); ctx.accept() } else { ctx.reject(['password']) }
        })
        client.on('ready', () => client.on('session', accept => accept().on('exec', (acc, _rej, info) => {
            const s = acc()
            setTimeout(() => {
                if (info.command === 'cli -c "show version"') { s.write(JUNOS); s.exit(0) } else if (info.command.startsWith('cli -c "show lldp')) { s.write('LLDP Neighbor Information:\n'); s.exit(0) } else { s.stderr.write(`sh: line 1: ${info.command.split(' ')[0]}: command not found\n`); s.exit(127) }
                s.end()
            }, 20)
        })))
        client.on('close', release)
        client.on('error', () => {})
    })
    return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, stats })))
}

export default async (t) => {
    const { ok, ev, C, sleep } = t
    const { srv, port, stats } = await fakeSwitch(3)
    try {
        await ev(`(() => { const c = ${C}; c.showDeviceMapper = true; c.cdr.detectChanges() })()`)
        await sleep(500)
        for (const conc of [8, 3]) {
            const before = { ...stats }
            const r = await ev(`(async () => {
                const m = ng.getComponent(document.querySelector('device-mapper'))
                const inv = Array.from({ length: 8 }, (_, i) => ({ hostname: 'qfx-' + i, mgmtIp: '127.0.0.1', sshUsername: 'root', sshPassword: 'pw', vendor: 'Juniper' }))
                const res = await m.discoverySvc.discoverLinksAmongInventory(inv, { port: ${port}, timeoutMs: 8000, concurrency: ${conc} })
                return { vendors: res.devices.map(d => d.vendor), summary: res.devices.__summary }
            })()`)
            ok(`all 8 devices discovered as Junos (shell login) at ${conc} parallel`, r.vendors.length === 8 && r.vendors.every(v => v === 'juniper-crpd'), JSON.stringify(r.summary))
            const conns = stats.conns - before.conns - (stats.dropped - before.dropped)
            ok(`two SSH connections per device at ${conc} parallel (probes batched)`, conns === 16, `${conns} accepted, ${stats.dropped - before.dropped} dropped`)
        }
    } finally {
        srv.close()
        await ev(`(() => { const c = ${C}; c.showDeviceMapper = false; c.cdr.detectChanges() })()`)
    }
}
