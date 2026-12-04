// Lines with endpoints, panel styling, copy/paste style, hover arrows.
export default async (t) => {
    const { C, CMD, MODS, ok, load, drag, click, key, ev, sleep, hover } = t
    const O = await t.origin()
    const A = id => ev(`(() => { const a = ${C}.topology.annotations.find(a => a.id === '${id}'); return a && JSON.parse(JSON.stringify(a)) })()`)
    const ends = () => ev(`[...document.querySelectorAll('.shape-handle.line-end')].map(e => { const r = e.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 } })`)

    await load([])
    await ev(`(() => { const c = ${C}; c.paletteShapesOpen = true; c.paletteFilter = ''; c.insertShapeAtCenter('line'); c.cdr.detectChanges() })()`)
    let L = await ev(`${C}.topology.annotations[0]`)
    ok('Line inserts a real two-endpoint line', L && L.type === 'line' && L.width === 160 && L.height === 0, JSON.stringify(L))
    const id = L.id
    let e = await ends()
    ok('a selected line shows two endpoint handles', e.length === 2, String(e.length))
    await drag(e[1], { x: e[1].x - 40, y: e[1].y + 120 })
    L = await A(id)
    ok('dragging the end handle moves only that end', L.width === 120 && L.height === 120, `${L.width}x${L.height}`)
    e = await ends()
    await drag(e[1], { x: e[1].x + 37, y: e[1].y - 100 }, 6, MODS.shift)
    L = await A(id)
    const ang = Math.atan2(L.height, L.width) * 180 / Math.PI
    ok('Shift-drag snaps the line angle to 15° steps', Math.abs(ang / 15 - Math.round(ang / 15)) < 0.01, ang.toFixed(2))
    const before = { x: L.x, y: L.y }
    const mid = await t.center('.shape-line-hit')
    await drag(mid, { x: mid.x + 60, y: mid.y + 40 })
    L = await A(id)
    ok('grabbing the line body moves it whole', L.x - before.x === 60 && L.y - before.y === 40, `${before.x},${before.y} → ${L.x},${L.y}`)

    await load([{ id: 'R1', type: 'rectangle', x: 200, y: 200, width: 120, height: 80, label: 'one' }, { id: 'R2', type: 'rectangle', x: 400, y: 200, width: 120, height: 80, label: 'two' }])
    await drag({ x: O.x + 150, y: O.y + 150 }, { x: O.x + 560, y: O.y + 320 })
    const hdr = await ev(`(document.querySelector('.shape-props-header span') || {}).textContent`)
    ok('the properties panel opens for a multi-shape selection', hdr === '2 shapes', hdr)
    await ev(`(() => { const c = ${C}; c.onShapePropChange('strokeColor', { target: { value: '#ff0000' } }); c.onShapePropChange('fontSize', { target: { value: '20' } }); c.cdr.detectChanges() })()`)
    const r = [await A('R1'), await A('R2')]
    ok('panel edits apply to every selected shape', r.every(a => a.strokeColor === '#ff0000' && a.fontSize === 20), r.map(a => a.strokeColor + '/' + a.fontSize).join(' '))

    await load([{ id: 'S', type: 'rectangle', x: 200, y: 200, width: 120, height: 80, fillColor: '#065f46', strokeWidth: 4, strokeDash: 'dotted', fontSize: 18 },
        { id: 'T', type: 'circle', x: 400, y: 200, width: 100, height: 100 }])
    await click({ x: O.x + 260, y: O.y + 240 })
    await key('C', 'KeyC', CMD | MODS.shift)
    await click({ x: O.x + 450, y: O.y + 250 })
    await key('V', 'KeyV', CMD | MODS.shift)
    const tt = await A('T')
    ok('Ctrl/Cmd+Shift+C then +V copies the style', tt.fillColor === '#065f46' && tt.strokeWidth === 4 && tt.strokeDash === 'dotted' && tt.width === 100, JSON.stringify(tt))

    await load([{ id: 'H', type: 'rectangle', x: 200, y: 200, width: 120, height: 80 }, { id: 'K', type: 'rectangle', x: 200, y: 450, width: 120, height: 80 }])
    await hover({ x: O.x + 260, y: O.y + 240 }); await sleep(150)
    ok('hovering a shape shows 4 blue arrows', (await ev(`document.querySelectorAll('.hover-arrow').length`)) === 4)
    await hover({ x: O.x + 335, y: O.y + 240 }); await sleep(60)
    const east = await ev(`(() => { const e = [...document.querySelectorAll('.hover-arrow')][1]; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 } })()`)
    ok('the arrows survive moving across the gap', !!east)
    if (east) { await click(east) }
    const after = await ev(`(() => { const c = ${C}; return { n: c.topology.annotations.length, links: c.topology.links.length } })()`)
    ok('clicking an arrow adds a linked copy', after.n === 3 && after.links === 1, JSON.stringify(after))
}
