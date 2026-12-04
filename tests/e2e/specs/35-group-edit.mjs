// Edit inside a group (double-click), and hover arrows on zones.
export default async (t) => {
    const { C, ok, ev, load, drag, click, key, sleep, hover } = t
    const O = await t.origin()
    const sel = () => ev(`[...${C}.selectedShapeIds].sort().join(',')`)
    const pos = () => ev(`${C}.topology.annotations.map(a => a.id + '@' + a.x + ',' + a.y).join(' ')`)
    const dbl = async (p) => {
        await t.mouse('mousePressed', p.x, p.y, { clickCount: 1 }); await t.mouse('mouseReleased', p.x, p.y, { clickCount: 1 })
        await t.mouse('mousePressed', p.x, p.y, { clickCount: 2 }); await t.mouse('mouseReleased', p.x, p.y, { clickCount: 2 })
        await sleep(100)
    }
    await load([
        { id: 'A', type: 'rectangle', x: 200, y: 200, width: 100, height: 60, groupId: 'g1' },
        { id: 'B', type: 'rectangle', x: 350, y: 200, width: 100, height: 60, groupId: 'g1' },
        { id: 'Z', type: 'rectangle', x: 200, y: 400, width: 100, height: 60 },
    ])
    await click({ x: O.x + 250, y: O.y + 230 })
    ok('a click selects the whole group', (await sel()) === 'A,B', await sel())
    await dbl({ x: O.x + 250, y: O.y + 230 })
    ok('double-click enters the group and selects just that member', (await ev(`${C}.editingGroupId`)) === 'g1' && (await sel()) === 'A', await sel())
    ok('the entered group gets a solid "editing" outline', (await ev(`document.querySelectorAll('.group-sel-box.editing').length`)) === 1)
    await click({ x: O.x + 400, y: O.y + 230 })
    ok('inside the group, a click selects a single member', (await sel()) === 'B', await sel())
    await drag({ x: O.x + 400, y: O.y + 230 }, { x: O.x + 430, y: O.y + 250 })
    ok('inside the group, dragging moves only that member', (await pos()) === 'A@200,200 B@380,220 Z@200,400', await pos())
    await key('Escape', 'Escape')
    ok('Esc leaves the group', (await ev(`${C}.editingGroupId`)) === null)
    await click({ x: O.x + 700, y: O.y + 600 }); await click({ x: O.x + 400, y: O.y + 240 })
    ok('after leaving, a click selects the whole group again', (await sel()) === 'A,B', await sel())
    await dbl({ x: O.x + 250, y: O.y + 230 })
    await click({ x: O.x + 250, y: O.y + 430 })
    ok('clicking a shape outside the group leaves it', (await ev(`${C}.editingGroupId`)) === null && (await sel()) === 'Z', await sel())

    // Hover arrows now appear on zones too (not on locked shapes).
    await load([{ id: 'ZN', type: 'rectangle', isZone: true, x: 200, y: 200, width: 300, height: 200, zoneNodeIds: [] },
        { id: 'LK', type: 'rectangle', locked: true, x: 600, y: 200, width: 100, height: 60 }])
    await hover({ x: O.x + 350, y: O.y + 300 }); await sleep(150)
    ok('hovering a zone shows the 4 blue arrows', (await ev(`document.querySelectorAll('.hover-arrow').length`)) === 4)
    await hover({ x: O.x + 900, y: O.y + 600 }); await sleep(450)
    await hover({ x: O.x + 650, y: O.y + 230 }); await sleep(150)
    ok('locked shapes still get no hover arrows', (await ev(`document.querySelectorAll('.hover-arrow').length`)) === 0)
}
