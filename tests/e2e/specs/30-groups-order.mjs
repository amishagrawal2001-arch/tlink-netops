// Ctrl/Cmd+G groups, Alt-click, ungroup, step z-order.
export default async (t) => {
    const { C, CMD, MODS, ok, load, drag, click, key, ev } = t
    const O = await t.origin()
    const sel = () => ev(`[...${C}.selectedShapeIds].sort().join(',') + '|' + [...${C}.selectedNodeIds].sort().join(',')`)
    const pos = () => ev(`[...${C}.topology.annotations, ...${C}.topology.nodes].map(x => x.id + '@' + x.x + ',' + x.y).join(' ')`)
    const empty = { x: O.x + 700, y: O.y + 600 }
    const shapes = [{ id: 'A', type: 'rectangle', x: 200, y: 200, width: 100, height: 60 }, { id: 'B', type: 'circle', x: 350, y: 200, width: 80, height: 80 }, { id: 'Z', type: 'rectangle', x: 200, y: 400, width: 100, height: 60 }]
    const dev = [{ id: 'n1', label: 'leaf-1', type: 'switch', x: 480, y: 200, status: 'stopped', ports: [] }]

    await load(shapes, dev)
    await drag({ x: O.x + 150, y: O.y + 150 }, { x: O.x + 600, y: O.y + 320 })
    await key('g', 'KeyG', CMD)
    await click(empty); await click({ x: O.x + 250, y: O.y + 230 })
    ok('Ctrl/Cmd+G groups; clicking one member selects the whole group', (await sel()) === 'A,B|n1', await sel())
    ok('a dashed group outline is drawn', (await ev(`document.querySelectorAll('.group-sel-box').length`)) === 1)
    await click(empty)
    await drag({ x: O.x + 250, y: O.y + 230 }, { x: O.x + 290, y: O.y + 260 })
    ok('dragging an unselected member moves the whole group', (await pos()) === 'A@240,230 B@390,230 Z@200,400 n1@520,230', await pos())
    await click(empty); await click({ x: O.x + 300, y: O.y + 280 }, MODS.alt)
    ok('Alt-click picks a single member', (await sel()) === 'A|', await sel())
    await click(empty); await click({ x: O.x + 300, y: O.y + 280 })
    await key('G', 'KeyG', CMD | MODS.shift)
    await click(empty); await click({ x: O.x + 300, y: O.y + 280 })
    ok('Ctrl/Cmd+Shift+G ungroups', (await sel()) === 'A|', await sel())

    await load(shapes, [])
    await click({ x: O.x + 250, y: O.y + 230 })
    await key(']', 'BracketRight', CMD)
    ok('Ctrl/Cmd+] brings one layer forward', (await ev(`${C}.topology.annotations.map(a => a.id).join('')`)) === 'BAZ')
    await key('[', 'BracketLeft', CMD)
    ok('Ctrl/Cmd+[ sends one layer back', (await ev(`${C}.topology.annotations.map(a => a.id).join('')`)) === 'ABZ')
}
