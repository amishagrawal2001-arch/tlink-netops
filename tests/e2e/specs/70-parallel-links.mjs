// Parallel straight links between diagonal devices end on both node borders.
export default async (t) => {
    const { C, ok, ev, load } = t
    const node = (id, x, y) => ({ id, label: id, type: 'switch', x, y, status: 'stopped', ports: [] })
    const links = [0, 1, 2, 3].map(i => ({ id: 'L' + i, sourceNodeId: 'a', targetNodeId: 'b', sourcePortId: '', targetPortId: '' }))
    await load([], [node('a', 400, 200), node('b', 150, 420)], links)
    await ev(`(() => { const c = ${C}; c.svc.setLinkStyle('straight'); c.cdr.detectChanges() })()`)
    const r = await ev(`(() => {
        const c = ${C}
        const box = n => ({ cx: c.nodeCx(n), cy: c.nodeCy(n), hw: c.nodeW(n) / 2, hh: c.nodeH(n) / 2 })
        const onBorder = (p, b) => (Math.abs(Math.abs(p.x - b.cx) - b.hw) < 0.5 && Math.abs(p.y - b.cy) <= b.hh + 0.5) || (Math.abs(Math.abs(p.y - b.cy) - b.hh) < 0.5 && Math.abs(p.x - b.cx) <= b.hw + 0.5)
        const [na, nb] = c.topology.nodes.map(box)
        return c.topology.links.map(l => {
            const m = c.linkPath(l).match(/M([-\\d.]+),([-\\d.]+) L([-\\d.]+),([-\\d.]+)/)
            const s = { x: +m[1], y: +m[2] }, e = { x: +m[3], y: +m[4] }
            return onBorder(s, na) && onBorder(e, nb)
        })
    })()`)
    ok('all 4 parallel diagonal links end on both node borders', r.length === 4 && r.every(Boolean), JSON.stringify(r))
}
