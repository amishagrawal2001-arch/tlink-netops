// Devices → Layout → Radial via the real menu.
export default async (t) => {
    const { C, ok, ev, load, click, sleep } = t
    const node = id => ({ id, label: id, type: 'switch', x: 100 + Math.random() * 50, y: 100, status: 'stopped', ports: [] })
    const link = (id, a, b) => ({ id, sourceNodeId: a, targetNodeId: b, sourcePortId: '', targetPortId: '' })
    await load([], ['hub', 's1', 's2', 's3', 's4'].map(node), [link('a', 'hub', 's1'), link('b', 'hub', 's2'), link('c', 'hub', 's3'), link('d', 'hub', 's4')])
    const devices = await ev(`(() => { const e = [...document.querySelectorAll('.netops-menubar .menu-trigger')].find(e => e.textContent.trim() === 'Devices'); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await click(devices); await sleep(100)
    const radial = await ev(`(() => { const e = [...document.querySelectorAll('.menu-dropdown .menu-item')].find(e => e.textContent.includes('Radial')); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    ok('Devices menu has a Radial layout', !!radial)
    if (!radial) { return }
    await click(radial); await sleep(100)
    const d = await ev(`(() => { const ns = ${C}.topology.nodes; const h = ns.find(n => n.id === 'hub'); return ns.filter(n => n !== h).map(n => Math.round(Math.hypot(n.x - h.x, n.y - h.y))) })()`)
    ok('Radial puts the hub in the centre with the others on one ring', Math.max(...d) - Math.min(...d) <= 1 && Math.min(...d) > 50, JSON.stringify(d))
    await sleep(50)
}
