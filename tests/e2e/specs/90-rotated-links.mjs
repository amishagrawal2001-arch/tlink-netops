// Links attached to a rotated shape follow the rotated outline.
export default async (t) => {
    const { C, ok, ev, load } = t
    const R = { id: 'R', type: 'rectangle', x: 300, y: 200, width: 200, height: 80, rotation: 90 }
    const K = { id: 'K', type: 'rectangle', x: 700, y: 200, width: 100, height: 80 }
    await load([R, K], [], [{ id: 'L', sourceAnnotationId: 'R', targetAnnotationId: 'K', sourceNodeId: '', targetNodeId: '', sourceAnchorX: 1, sourceAnchorY: 0.5, targetAnchorX: 0, targetAnchorY: 0.5 }])
    const start = await ev(`(() => { const c = ${C}; const m = c.linkPath(c.topology.links[0]).match(/M([-\\d.]+),([-\\d.]+)/); return { x: +m[1], y: +m[2] } })()`)
    // R's centre is (400,240); its east side (local x=w) turned 90° is 100px below the centre.
    ok('an anchored link starts on the rotated side of the shape', Math.abs(start.x - 400) < 0.5 && Math.abs(start.y - 340) < 0.5, JSON.stringify(start))
    // A point just outside that rotated side should snap to the same anchor.
    const a = await ev(`${C}._nearestEdgeAnchor(${C}.topology.annotations[0], 405, 352)`)
    ok("the nearest-edge anchor is found in the shape's own frame", Math.abs(a.x - 1) < 0.01 && Math.abs(a.y - 0.475) < 0.05, JSON.stringify(a))
    // Without an anchor the link leaves from the rotated outline toward K.
    await load([R, K], [], [{ id: 'L2', sourceAnnotationId: 'R', targetAnnotationId: 'K', sourceNodeId: '', targetNodeId: '' }])
    const p = await ev(`(() => { const c = ${C}; const m = c.linkPath(c.topology.links[0]).match(/M([-\\d.]+),([-\\d.]+)/); return { x: +m[1], y: +m[2] } })()`)
    // Rotated 90°, R covers x 360..440 and y 140..340, so its right edge is x = 440.
    ok('an unanchored link leaves from the rotated outline', Math.abs(p.x - 440) < 1 && p.y >= 140 && p.y <= 340, JSON.stringify(p))
}
