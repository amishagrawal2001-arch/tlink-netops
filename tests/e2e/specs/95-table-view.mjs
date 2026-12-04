// Table View: add / delete rows with the toolbar and keyboard; vendor change renames ports.
export default async (t) => {
    const { C, CMD, ok, ev, load, click, key, sleep } = t
    const port = (id, label) => ({ id, label, enabled: true })
    await load([], [
        { id: 'a', label: 'leaf-1', type: 'switch', vendor: 'Juniper', x: 100, y: 100, status: 'stopped', ports: [port('et0', 'et-0/0/0'), port('et1', 'et-0/0/1')] },
        { id: 'b', label: 'leaf-2', type: 'switch', vendor: 'Juniper', x: 300, y: 100, status: 'stopped', ports: [port('et0', 'et-0/0/0')] },
    ], [{ id: 'l1', sourceNodeId: 'a', targetNodeId: 'b', sourcePortId: 'et0', targetPortId: 'et0' }])
    await ev(`(() => { const c = ${C}; c.openTableView('nodes'); c.cdr.detectChanges() })()`)
    await sleep(200)
    const btn = (text) => ev(`(() => { const e = [...document.querySelectorAll('.tt-header .tt-btn')].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})); if (!e || e.disabled) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    const nodes = () => ev(`${C}.topology.nodes.map(n => n.label)`)

    // + Device, type a name, Enter
    const add = await btn('+ Device')
    ok('the Devices tab has a "+ Device" button', !!add)
    if (add) { await click(add) }
    await sleep(100)
    await ev(`(() => { const i = document.querySelector('.tt-editor'); i.value = 'border-1'; i.dispatchEvent(new Event('input')) })()`)
    await key('Enter', 'Enter')
    ok('adding a row creates a device and lets you name it', (await nodes()).includes('border-1'), JSON.stringify(await nodes()))

    // Ctrl/Cmd+Delete on the new row deletes it; Ctrl/Cmd+Z restores it
    await ev(`(() => { const t = ng.getComponent(document.querySelector('topology-table')); const r = t.rows.findIndex(x => x.cells.label === 'border-1'); t.active = { r, c: 0 }; t.anchor = { r, c: 0 }; t.scroller.nativeElement.focus(); t.cdr.detectChanges() })()`)
    await key('Delete', 'Delete', CMD)
    ok('Ctrl/Cmd+Delete deletes the selected row', !(await nodes()).includes('border-1'), JSON.stringify(await nodes()))
    await key('z', 'KeyZ', CMD)
    ok('Ctrl/Cmd+Z brings it back', (await nodes()).includes('border-1'))

    // Interfaces tab: + Interface on leaf-1 is named et-0/0/2
    await ev(`(() => { const t = ng.getComponent(document.querySelector('topology-table')); t.setEntity('ports'); t.active = { r: 0, c: 0 }; t.anchor = { r: 0, c: 0 }; t.cdr.detectChanges() })()`)
    await sleep(100)
    const addIf = await btn('+ Interface')
    ok('the Interfaces tab has a "+ Interface" button', !!addIf)
    if (addIf) { await click(addIf) }
    await key('Escape', 'Escape')
    const p = await ev(`${C}.topology.nodes.find(n => n.id === 'a').ports.map(p => p.label)`)
    ok('the new interface is named for the vendor (et-0/0/2)', p.at(-1) === 'et-0/0/2', JSON.stringify(p))

    // Deleting a device's interface row with a link deletes the link too
    await ev(`(() => { const t = ng.getComponent(document.querySelector('topology-table')); const r = t.rows.findIndex(x => x.id === 'a/et0'); t.active = { r, c: 0 }; t.anchor = { r, c: 0 }; t.cdr.detectChanges() })()`)
    if (process.env.E2E_SHOTS) {
        const { writeFileSync } = await import('node:fs')
        const r = await t.send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(`${process.env.E2E_SHOTS}/table-view.png`, Buffer.from(r.result.data, 'base64'))
    }
    const del = await btn('Delete')
    if (del) { await click(del) }
    ok('deleting a cabled interface also deletes its link', (await ev(`${C}.topology.links.length`)) === 0)
    const status = await ev(`document.querySelector('.tt-status')?.textContent`)
    ok('the status line says what was deleted', /Deleted 1 interface and 1 link/.test(status ?? ''), status)

    // Vendor change in the Devices tab renames generated ports
    await ev(`(() => { const t = ng.getComponent(document.querySelector('topology-table')); t.setEntity('nodes'); t.cdr.detectChanges() })()`)
    await ev(`${C}.svc.updateNodeConfig('b', { vendor: 'Arista' })`)
    const pb = await ev(`${C}.topology.nodes.find(n => n.id === 'b').ports.map(p => p.label)`)
    ok('changing a device to Arista renames et-0/0/0 → Ethernet1', JSON.stringify(pb) === '["Ethernet1"]', JSON.stringify(pb))
    await ev(`(() => { const c = ${C}; c.showTableView = false; c.cdr.detectChanges() })()`)
}
