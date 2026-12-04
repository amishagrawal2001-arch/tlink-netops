// Device Mapper layout: no wrapped buttons, aligned hostnames, common login.
export default async (t) => {
    const { C, ok, ev, sleep } = t
    const devs = ['san-q5240-11', 'san-q5241-uef-03', 'san-q5241-uef-04', 'san-q5241-08', 'san-hp-ai-srv12']
        .map(h => ({ hostname: h, mgmtIp: h, vendor: 'Juniper', model: 'QFX5240', sshUsername: 'root' }))
    await ev(`window.netopsAPI.prefSet('device-inventory', ${JSON.stringify(devs)})`)
    await ev(`(() => { const c = ${C}; c.showLicenseDialog = false; c.showDeviceMapper = true; c.cdr.detectChanges() })()`)
    await sleep(800)
    const M = `ng.getComponent(document.querySelector('device-mapper'))`
    await ev(`(() => { const m = ${M}; m.discoveredDevices.slice(0, 2).forEach(d => { d.lastProbe = { status: 'ok', at: Date.now() }; m.selectedDeviceHosts.add(d.hostname.toLowerCase()) }); m.cdr.detectChanges() })()`)
    await sleep(150)
    for (const width of [1280, 900]) {
        await t.send('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false })
        await sleep(200)
        const tall = await ev(`[...document.querySelectorAll('.mapper-dialog .mapper-btn')].filter(b => b.getClientRects().length && b.getBoundingClientRect().height > 34).map(b => b.textContent.trim())`)
        ok(`no button label wraps at ${width}px`, tall.length === 0, JSON.stringify(tall))
        const xs = await ev(`[...document.querySelectorAll('.hostname-cell .mapper-inline-edit')].map(e => Math.round(e.getBoundingClientRect().left))`)
        ok(`hostnames line up in one column at ${width}px`, xs.length === 5 && new Set(xs).size === 1, JSON.stringify(xs))
        const clipped = await ev(`[...document.querySelectorAll('.hostname-cell .mapper-inline-edit')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.value)`)
        ok(`full hostnames are visible at ${width}px`, clipped.length === 0, JSON.stringify(clipped))
    }
    await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
    // Common login → default credential profile; empty cells show "common".
    await ev(`(async () => { const m = ${M}; m.commonUser = 'admin'; m.commonPass = 'secret'; await m.saveCommonLogin(); m.cdr.detectChanges() })()`)
    await sleep(100)
    const prof = await ev(`window.netopsAPI.prefGet('credential-profiles')`)
    ok('saving the common login stores a default profile', Array.isArray(prof) && prof.some(p => p.isDefault && p.username === 'admin'), JSON.stringify(prof).slice(0, 200))
    const ph = await ev(`[...document.querySelectorAll('.mapper-inv-table input[type=password]')].map(e => e.placeholder)`)
    ok('empty password cells show the "common" placeholder', ph.length === 5 && ph.every(p => p === 'common'), JSON.stringify(ph))
    const hint = await ev(`[...document.querySelectorAll('.mapper-common-hint')].map(e => e.textContent).join(' ').replace(/\\s+/g, ' ').trim()`)
    ok('devices with their own username + the common password are flagged as mixed', /5 mixed/.test(hint), hint)
    const mixedCells = await ev(`document.querySelectorAll('td.mapper-login-mixed').length`)
    ok('their login cells are marked', mixedCells === 10, String(mixedCells))
    if (process.env.E2E_SHOTS) {
        const { writeFileSync } = await import('node:fs')
        const r = await t.send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(`${process.env.E2E_SHOTS}/device-mapper.png`, Buffer.from(r.result.data, 'base64'))
    }
    await ev(`(() => { const m = ${M}; m.activeTab = 'mapping'; m.cdr.detectChanges() })()`)
    await sleep(100)
    ok('the Mapping tab explains what to do when the canvas has no devices', !!(await ev(`document.querySelector('.mapper-table-wrap .mapper-empty')`)))
    await ev(`(async () => { const m = ${M}; await m.clearCommonLogin(); m.close(); ${C}.showDeviceMapper = false; ${C}.cdr.detectChanges() })()`)
}
