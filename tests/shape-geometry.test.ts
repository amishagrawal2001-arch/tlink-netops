import { localToWorld, minShapeSize, resizeBox } from '../renderer/src/services/shape-geometry'

const box = { x: 100, y: 100, w: 200, h: 100 }
const close = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    expect(a.x).toBeCloseTo(b.x, 6)
    expect(a.y).toBeCloseTo(b.y, 6)
}

describe('resizeBox', () => {
    it('unrotated: dragging a handle moves only that side', () => {
        expect(resizeBox(box, 0, 'e', 50, 999)).toEqual({ x: 100, y: 100, w: 250, h: 100 })
        expect(resizeBox(box, 0, 'w', -30, 0)).toEqual({ x: 70, y: 100, w: 230, h: 100 })
        expect(resizeBox(box, 0, 'se', 20, 10)).toEqual({ x: 100, y: 100, w: 220, h: 110 })
        expect(resizeBox(box, 0, 'nw', 20, 10)).toEqual({ x: 120, y: 110, w: 180, h: 90 })
    })

    it('rotated: the opposite side stays where it is on screen', () => {
        for (const rot of [30, 90, 135, 200]) {
            // Dragging the east handle: the west edge midpoint must not move.
            const westBefore = localToWorld(box, rot, 0, box.h / 2)
            const t = rot * Math.PI / 180
            // Move the mouse 40px along the shape's own x axis.
            const b = resizeBox(box, rot, 'e', 40 * Math.cos(t), 40 * Math.sin(t))
            expect(b.w).toBeCloseTo(240)
            expect(b.h).toBeCloseTo(100)
            close(localToWorld(b, rot, 0, b.h / 2), westBefore)
            // Corner: the opposite corner is pinned.
            const nwBefore = localToWorld(box, rot, 0, 0)
            const c = resizeBox(box, rot, 'se', 15, -25)
            close(localToWorld(c, rot, 0, 0), nwBefore)
        }
    })

    it('Shift keeps the aspect ratio; Alt resizes about the centre', () => {
        const a = resizeBox(box, 0, 'se', 100, 0, { keepAspect: true })
        expect(a.w / a.h).toBeCloseTo(2)
        expect(a).toMatchObject({ x: 100, y: 100, w: 300, h: 150 })
        const e = resizeBox(box, 0, 'e', 100, 0, { keepAspect: true })
        expect(e).toMatchObject({ w: 300, h: 150 })
        expect(e.y + e.h / 2).toBeCloseTo(150)                 // grows evenly up and down
        const c = resizeBox(box, 0, 'e', 20, 0, { fromCenter: true })
        expect(c).toEqual({ x: 80, y: 100, w: 240, h: 100 })   // both sides moved 20
    })

    it('clamps to the minimum without flipping; lines may be thin', () => {
        const m = resizeBox(box, 0, 'e', -500, 0)
        expect(m).toEqual({ x: 100, y: 100, w: 10, h: 100 })
        const line = { x: 0, y: 0, w: 120, h: 4 }
        expect(resizeBox(line, 0, 's', 0, -10, minShapeSize('line-h')).h).toBe(2)
        expect(resizeBox(line, 0, 'e', 30, 0, minShapeSize('line-h'))).toEqual({ x: 0, y: 0, w: 150, h: 4 })
    })
})

// eslint-disable-next-line import/first
import { legacyLineToPoints, lineEndpoints, lineFromPoints, snapLineAngle } from '../renderer/src/services/shape-geometry'

describe('lines', () => {
    it('lineFromPoints ↔ lineEndpoints round-trip in every direction', () => {
        const cases: Array<[number, number, number, number]> = [
            [0, 0, 100, 50], [100, 50, 0, 0], [100, 0, 0, 50], [0, 50, 100, 0], [10, 10, 10, 90], [5, 7, 80, 7],
        ]
        for (const [x1, y1, x2, y2] of cases) {
            const b = lineFromPoints(x1, y1, x2, y2)
            expect(b.width).toBeGreaterThanOrEqual(0)
            expect(b.height).toBeGreaterThanOrEqual(0)
            expect(lineEndpoints(b)).toEqual({ x1, y1, x2, y2 })
        }
    })

    it('legacy line-h becomes the line it visibly drew', () => {
        // 120×10 bar → horizontal line through its centre
        expect(legacyLineToPoints(100, 100, 120, 10)).toEqual({ x1: 100, y1: 105, x2: 220, y2: 105 })
        // rotated 90° about the centre → vertical
        expect(legacyLineToPoints(100, 100, 120, 10, 90)).toEqual({ x1: 160, y1: 45, x2: 160, y2: 165 })
        // the sequence template's 4×280 "lifeline" → vertical along its long side
        expect(legacyLineToPoints(0, 0, 4, 280)).toEqual({ x1: 2, y1: 0, x2: 2, y2: 280 })
    })

    it('Shift snaps the angle to 15° steps, keeping the length', () => {
        const p = snapLineAngle(0, 0, 100, 8)
        expect(p).toEqual({ x: 100.32, y: 0 })
        const q = snapLineAngle(0, 0, 70, 72)
        expect(q.x).toBeCloseTo(q.y, 1)           // 45°
        expect(Math.hypot(q.x, q.y)).toBeCloseTo(Math.hypot(70, 72), 1)
    })
})

// eslint-disable-next-line import/first
import { stepOrder } from '../renderer/src/services/shape-geometry'

describe('stepOrder', () => {
    const L = (s: string) => s.split('').map(id => ({ id }))
    const ids = (l: Array<{ id: string }>) => l.map(x => x.id).join('')
    it('moves one layer forward / backward', () => {
        expect(ids(stepOrder(L('abcde'), new Set(['b']), 'forward'))).toBe('acbde')
        expect(ids(stepOrder(L('abcde'), new Set(['d']), 'backward'))).toBe('abdce')
    })
    it('a selected block moves together and keeps its order', () => {
        expect(ids(stepOrder(L('abcde'), new Set(['b', 'c']), 'forward'))).toBe('adbce')
        expect(ids(stepOrder(L('abcde'), new Set(['c', 'd']), 'backward'))).toBe('acdbe')
        expect(ids(stepOrder(L('abcde'), new Set(['a', 'c']), 'forward'))).toBe('badce')
    })
    it('already at the top / bottom → unchanged', () => {
        expect(ids(stepOrder(L('abc'), new Set(['c']), 'forward'))).toBe('abc')
        expect(ids(stepOrder(L('abc'), new Set(['a']), 'backward'))).toBe('abc')
    })
})

describe('rectExitPoint (parallel links leave the node border)', () => {
    const { rectExitPoint } = require('../renderer/src/services/shape-geometry')
    const onBorder = (p: { x: number; y: number }, cx: number, cy: number, hw: number, hh: number) =>
        Math.abs(Math.abs(p.x - cx) - hw) < 1e-6 && Math.abs(p.y - cy) <= hh + 1e-6 ||
        Math.abs(Math.abs(p.y - cy) - hh) < 1e-6 && Math.abs(p.x - cx) <= hw + 1e-6

    it('every shifted diagonal line ends exactly on the box border', () => {
        // Two 180x180 nodes on a diagonal, 4 parallel links shifted ±5/±15.
        const a = { x: 565, y: 645 }, b = { x: 253, y: 825 }
        const len = Math.hypot(b.x - a.x, b.y - a.y)
        const px = -(b.y - a.y) / len, py = (b.x - a.x) / len
        for (const shift of [-15, -5, 5, 15]) {
            const s0 = { x: a.x + px * shift, y: a.y + py * shift }
            const t0 = { x: b.x + px * shift, y: b.y + py * shift }
            const e1 = rectExitPoint(a.x, a.y, 90, 90, s0, t0)!
            const e2 = rectExitPoint(b.x, b.y, 90, 90, t0, s0)!
            expect(onBorder(e1, a.x, a.y, 90, 90)).toBe(true)
            expect(onBorder(e2, b.x, b.y, 90, 90)).toBe(true)
            // and the two ends stay on the shifted line (parallel to the centre line)
            const cross = (e2.x - e1.x) * (b.y - a.y) - (e2.y - e1.y) * (b.x - a.x)
            expect(Math.abs(cross)).toBeLessThan(1e-6 * len * len)
        }
    })

    it('vertical pair exits through the bottom edge', () => {
        expect(rectExitPoint(0, 0, 90, 90, { x: 10, y: 0 }, { x: 10, y: 400 })).toEqual({ x: 10, y: 90 })
    })

    it('returns null when the start is outside the box', () => {
        expect(rectExitPoint(0, 0, 10, 10, { x: 50, y: 0 }, { x: 100, y: 0 })).toBeNull()
    })
})

describe('worldToLocal (links on rotated shapes)', () => {
    const { worldToLocal, localToWorld } = require('../renderer/src/services/shape-geometry')
    it('is the inverse of localToWorld', () => {
        const b = { x: 100, y: 50, w: 200, h: 80 }
        for (const rot of [0, 30, 90, 135, -45]) {
            for (const [px, py] of [[0, 0], [200, 40], [50, 80], [123, 7]]) {
                const w = localToWorld(b, rot, px, py)
                const l = worldToLocal(b, rot, w.x, w.y)
                expect(l.x).toBeCloseTo(px, 9)
                expect(l.y).toBeCloseTo(py, 9)
            }
        }
    })
    it('the east side midpoint of a shape turned 90° sits below its centre', () => {
        const b = { x: 0, y: 0, w: 200, h: 80 }
        const p = localToWorld(b, 90, 200, 40)
        expect(p.x).toBeCloseTo(100, 9)
        expect(p.y).toBeCloseTo(140, 9)
    })
})
