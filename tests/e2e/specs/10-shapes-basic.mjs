// draw.io-style basics: rotated resize, drag, group drag, nudge, duplicate, undo.
export default async (t) => {
    const { C, CMD, ok, load, drag, click, key, center, ev, sleep } = t
    const O = await t.origin()
    const ann = id => ev(`(() => { const a = ${C}.topology.annotations.find(a => a.id === '${id}'); return a && { x: +a.x.toFixed(2), y: +a.y.toFixed(2), w: +a.width.toFixed(2), h: +a.height.toFixed(2) } })()`)

    await load([{ id: 'R', type: 'rectangle', x: 300, y: 250, width: 200, height: 100, rotation: 30 }])
    await click({ x: O.x + 400, y: O.y + 300 })
    const west = () => ev(`(() => { const a = ${C}.topology.annotations[0]; const t = Math.PI / 6; return { x: a.x + a.width/2 - a.width/2*Math.cos(t), y: a.y + a.height/2 - a.width/2*Math.sin(t), w: a.width } })()`)
    const w0 = await west()
    const e = await center('.shape-handle.h-e')
    await drag(e, { x: e.x + 50 * Math.cos(Math.PI / 6), y: e.y + 50 * Math.sin(Math.PI / 6) })
    const w1 = await west()
    ok('rotated resize keeps the opposite edge in place', Math.hypot(w1.x - w0.x, w1.y - w0.y) < 1.5 && w1.w > 240, JSON.stringify({ w0, w1 }))

    await load([{ id: 'A', type: 'rectangle', x: 300, y: 300, width: 160, height: 100 }])
    await drag({ x: O.x + 305, y: O.y + 350 }, { x: O.x + 365, y: O.y + 410 })
    const a2 = await ann('A')
    ok('grabbing just inside the border moves the shape', a2.x === 360 && a2.y === 360 && (await ev(`${C}.topology.links.length`)) === 0, JSON.stringify(a2))

    await load([{ id: 'A', type: 'rectangle', x: 300, y: 300, width: 100, height: 60 }, { id: 'B', type: 'circle', x: 450, y: 300, width: 80, height: 80 }],
        [{ id: 'n1', label: 'leaf-1', type: 'switch', x: 600, y: 300, status: 'stopped', ports: [] }])
    await drag({ x: O.x + 250, y: O.y + 250 }, { x: O.x + 720, y: O.y + 420 })
    await drag({ x: O.x + 350, y: O.y + 330 }, { x: O.x + 390, y: O.y + 360 })
    const pos = await ev(`(() => { const c = ${C}; const g = id => { const a = c.topology.annotations.find(a => a.id === id) || c.topology.nodes.find(n => n.id === id); return a.x + ',' + a.y }; return [g('A'), g('B'), g('n1')].join(' ') })()`)
    ok('sweep-select then drag moves shapes and devices together', pos === '340,330 490,330 640,330', pos)
    await click({ x: O.x + 380, y: O.y + 360 })
    const nar = await ev(`[...${C}.selectedShapeIds].join(',') + '|' + ${C}.selectedNodeIds.size`)
    ok('a plain click on a selected shape narrows the selection to it', nar === 'A|0', nar)
    await key('z', 'KeyZ', CMD)
    ok('a group drag undoes in one step', (await ev(`${C}.topology.annotations.find(a => a.id === 'B').x`)) === 450)

    await load([{ id: 'A', type: 'rectangle', x: 300, y: 300, width: 100, height: 60 }])
    await click({ x: O.x + 350, y: O.y + 330 })
    for (let i = 0; i < 5; i++) { await key('ArrowRight', 'ArrowRight') }
    await key('ArrowDown', 'ArrowDown', t.MODS.shift)
    const a4 = await ann('A')
    ok('arrow keys nudge 1px; Shift+arrow nudges a grid cell', a4.x === 305 && a4.y === 340, JSON.stringify(a4))
    await key('z', 'KeyZ', CMD)
    const u4 = await ann('A')
    ok('a burst of nudges undoes in one step', u4.x === 300 && u4.y === 300, JSON.stringify(u4))
    await click({ x: O.x + 350, y: O.y + 330 })
    await key('d', 'KeyD', CMD)
    const d5 = await ev(`(() => { const a = ${C}.topology.annotations; return [a.length, a[1] && (a[1].x + ',' + a[1].y)].join(' ') })()`)
    ok('Ctrl/Cmd+D duplicates at +20,+20', d5 === '2 320,320', d5)

    await load([{ id: 'A', type: 'rectangle', x: 300, y: 300, width: 100, height: 60 }, { id: 'B', type: 'circle', x: 450, y: 300, width: 80, height: 80 }],
        [{ id: 'n1', label: 'leaf-1', type: 'switch', x: 600, y: 300, status: 'stopped', ports: [] }])
    await drag({ x: O.x + 250, y: O.y + 250 }, { x: O.x + 720, y: O.y + 420 })
    await key('Delete', 'Delete')
    const left = await ev(`${C}.topology.annotations.length + ${C}.topology.nodes.length`)
    await key('z', 'KeyZ', CMD)
    const back = await ev(`${C}.topology.annotations.length + ${C}.topology.nodes.length`)
    ok('deleting shapes + a device, then one undo restores all three', left === 0 && back === 3, `${left} → ${back}`)
    await sleep(50)
}
