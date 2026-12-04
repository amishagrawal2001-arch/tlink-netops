// Shape geometry for draw.io-style editing — pure functions, unit-tested.
//
// Shapes are stored unrotated (x, y, w, h) and drawn rotated about their
// centre. Resizing a rotated shape must therefore work in the shape's own
// frame and then place the new centre back in world space, otherwise the
// side you are NOT dragging drifts across the screen.

export interface Box { x: number; y: number; w: number; h: number }

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export interface ResizeOptions {
    /** Shift: keep the original width:height ratio. */
    keepAspect?: boolean
    /** Alt: resize symmetrically about the centre. */
    fromCenter?: boolean
    minW?: number
    minH?: number
}

/**
 * New box for dragging `handle` by (dx, dy) world pixels from the drag start.
 * `orig` is the box at drag start; `rotation` in degrees.
 */
export function resizeBox (
    orig: Box, rotation: number, handle: ResizeHandle, dx: number, dy: number, opts: ResizeOptions = {},
): Box {
    const minW = opts.minW ?? 10
    const minH = opts.minH ?? 10
    const t = (rotation || 0) * Math.PI / 180
    const cos = Math.cos(t)
    const sin = Math.sin(t)
    // World delta → shape-local delta (undo the rotation).
    const lx = dx * cos + dy * sin
    const ly = -dx * sin + dy * cos

    const hasE = handle.includes('e')
    const hasW = handle.includes('w')
    const hasN = handle.includes('n')
    const hasS = handle.includes('s')

    // Local box centred on the original centre.
    let left = -orig.w / 2
    let right = orig.w / 2
    let top = -orig.h / 2
    let bottom = orig.h / 2
    if (hasE) { right += lx; if (opts.fromCenter) { left -= lx } }
    if (hasW) { left += lx; if (opts.fromCenter) { right -= lx } }
    if (hasS) { bottom += ly; if (opts.fromCenter) { top -= ly } }
    if (hasN) { top += ly; if (opts.fromCenter) { bottom -= ly } }

    let w = right - left
    let h = bottom - top

    if (opts.keepAspect && orig.w > 0 && orig.h > 0) {
        const ratio = orig.w / orig.h
        const horiz = hasE || hasW
        const vert = hasN || hasS
        if (horiz && vert) {
            // Corner: follow whichever axis changed more.
            const s = Math.max(Math.abs(w) / orig.w, Math.abs(h) / orig.h)
            w = orig.w * s * Math.sign(w || 1)
            h = orig.h * s * Math.sign(h || 1)
        } else if (horiz) {
            h = w / ratio
        } else {
            w = h * ratio
        }
    }

    // Clamp to the minimum (don't flip through zero).
    w = Math.max(minW, w)
    h = Math.max(minH, h)
    if (opts.keepAspect && orig.w > 0 && orig.h > 0) {
        const ratio = orig.w / orig.h
        if (w / h > ratio) { h = w / ratio } else { w = h * ratio }
    }

    // Re-anchor: the edges NOT being dragged stay put (or the centre, with Alt).
    let cxl: number
    let cyl: number
    if (opts.fromCenter) {
        cxl = 0
        cyl = 0
    } else {
        if (hasE) { cxl = -orig.w / 2 + w / 2 } else if (hasW) { cxl = orig.w / 2 - w / 2 } else { cxl = 0 }
        if (hasS) { cyl = -orig.h / 2 + h / 2 } else if (hasN) { cyl = orig.h / 2 - h / 2 } else { cyl = 0 }
    }
    // Local centre offset → world.
    const ocx = orig.x + orig.w / 2
    const ocy = orig.y + orig.h / 2
    const cx = ocx + cxl * cos - cyl * sin
    const cy = ocy + cxl * sin + cyl * cos
    return { x: cx - w / 2, y: cy - h / 2, w, h }
}

/** World position of a local point (px, py measured from the box's top-left) on a rotated box. */
export function localToWorld (b: Box, rotation: number, px: number, py: number): { x: number; y: number } {
    const t = (rotation || 0) * Math.PI / 180
    const cx = b.x + b.w / 2
    const cy = b.y + b.h / 2
    const lx = px - b.w / 2
    const ly = py - b.h / 2
    return { x: cx + lx * Math.cos(t) - ly * Math.sin(t), y: cy + lx * Math.sin(t) + ly * Math.cos(t) }
}

/**
 * Inverse of localToWorld: a world point → coordinates in the shape's own
 * unrotated frame, relative to the box's top-left corner.
 */
export function worldToLocal (b: Box, rotation: number, wx: number, wy: number): { x: number; y: number } {
    const t = -(rotation || 0) * Math.PI / 180
    const cx = b.x + b.w / 2
    const cy = b.y + b.h / 2
    const dx = wx - cx
    const dy = wy - cy
    return { x: b.w / 2 + dx * Math.cos(t) - dy * Math.sin(t), y: b.h / 2 + dx * Math.sin(t) + dy * Math.cos(t) }
}

/** Minimum size for a shape type — lines may be thin. */
export function minShapeSize (type: string): { minW: number; minH: number } {
    if (type === 'line-h') { return { minW: 10, minH: 2 } }
    if (type === 'text') { return { minW: 20, minH: 12 } }
    return { minW: 10, minH: 10 }
}

// ─── Lines ────────────────────────────────────────────────────────────────────

export type LineCorner = 'tl' | 'tr' | 'bl' | 'br'

export interface LineBox { x: number; y: number; width: number; height: number; lineStart: LineCorner }

/** Endpoints of a 'line' annotation (start → end). */
export function lineEndpoints (a: { x: number; y: number; width: number; height: number; lineStart?: LineCorner }): { x1: number; y1: number; x2: number; y2: number } {
    const s = a.lineStart ?? 'tl'
    const left = a.x
    const right = a.x + a.width
    const top = a.y
    const bottom = a.y + a.height
    const sx = s === 'tr' || s === 'br' ? right : left
    const sy = s === 'bl' || s === 'br' ? bottom : top
    return { x1: sx, y1: sy, x2: sx === left ? right : left, y2: sy === top ? bottom : top }
}

/** Bounding-box form of a line through two points. */
export function lineFromPoints (x1: number, y1: number, x2: number, y2: number): LineBox {
    const lineStart: LineCorner = `${y1 <= y2 ? 't' : 'b'}${x1 <= x2 ? 'l' : 'r'}` as LineCorner
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1), lineStart }
}

/**
 * Legacy 'line-h' (a thin bar of w×h rotated about its centre) → the line
 * it visibly drew. The line runs along the box's longer side.
 */
export function legacyLineToPoints (x: number, y: number, w: number, h: number, rotation = 0): { x1: number; y1: number; x2: number; y2: number } {
    const cx = x + w / 2
    const cy = y + h / 2
    const vertical = h > w
    const half = (vertical ? h : w) / 2
    const t = (rotation || 0) * Math.PI / 180 + (vertical ? Math.PI / 2 : 0)
    const dx = half * Math.cos(t)
    const dy = half * Math.sin(t)
    const r = (v: number) => Math.round(v * 100) / 100
    return { x1: r(cx - dx), y1: r(cy - dy), x2: r(cx + dx), y2: r(cy + dy) }
}

/** Shift-drag an endpoint: constrain the angle from the fixed end to `stepDeg` steps. */
export function snapLineAngle (fx: number, fy: number, px: number, py: number, stepDeg = 15): { x: number; y: number } {
    const len = Math.hypot(px - fx, py - fy)
    if (!len) { return { x: px, y: py } }
    const step = stepDeg * Math.PI / 180
    const a = Math.round(Math.atan2(py - fy, px - fx) / step) * step
    const r = (v: number) => Math.round(v * 100) / 100
    return { x: r(fx + len * Math.cos(a)), y: r(fy + len * Math.sin(a)) }
}

/** Style fields copied by Copy Style / Paste Style (draw.io Ctrl+Shift+C/V). */
export const STYLE_KEYS = [
    'fillColor', 'strokeColor', 'strokeWidth', 'strokeDash', 'opacity', 'cornerRadius',
    'arrowStart', 'arrowEnd', 'fontSize', 'fontColor', 'fontWeight', 'fontItalic', 'textAlign',
] as const

// ─── Stacking order ───────────────────────────────────────────────────────────

/**
 * Move the items in `ids` one layer forward (towards the end of the list,
 * drawn later = on top) or backward, keeping their relative order. Selected
 * items that are already adjacent move as a block.
 */
export function stepOrder<T extends { id: string }> (list: T[], ids: Set<string>, dir: 'forward' | 'backward'): T[] {
    const out = [...list]
    if (dir === 'forward') {
        for (let i = out.length - 2; i >= 0; i--) {
            if (ids.has(out[i].id) && !ids.has(out[i + 1].id)) {
                // Swap past the next unselected item, carrying the selected block behind it.
                let j = i
                while (j >= 0 && ids.has(out[j].id)) { j-- }
                const block = out.splice(j + 1, i - j)
                out.splice(j + 2, 0, ...block)
                i = j + 1
            }
        }
    } else {
        for (let i = 1; i < out.length; i++) {
            if (ids.has(out[i].id) && !ids.has(out[i - 1].id)) {
                let j = i
                while (j < out.length && ids.has(out[j].id)) { j++ }
                const block = out.splice(i, j - i)
                out.splice(i - 1, 0, ...block)
                i = i - 1 + block.length
            }
        }
    }
    return out
}

/**
 * Point where the ray from `from` (inside the box centred at cx,cy with
 * half-sizes hw,hh) toward `toward` leaves the box. Null when `from` is
 * outside the box or the two points coincide.
 */
export function rectExitPoint (
    cx: number, cy: number, hw: number, hh: number,
    from: { x: number; y: number }, toward: { x: number; y: number },
): { x: number; y: number } | null {
    const eps = 1e-6
    if (Math.abs(from.x - cx) > hw + eps || Math.abs(from.y - cy) > hh + eps) { return null }
    const dx = toward.x - from.x
    const dy = toward.y - from.y
    if (Math.abs(dx) < eps && Math.abs(dy) < eps) { return null }
    let t = Infinity
    if (Math.abs(dx) > eps) { t = Math.min(t, ((dx > 0 ? cx + hw : cx - hw) - from.x) / dx) }
    if (Math.abs(dy) > eps) { t = Math.min(t, ((dy > 0 ? cy + hh : cy - hh) - from.y) / dy) }
    if (!isFinite(t) || t < 0) { return null }
    return { x: from.x + dx * t, y: from.y + dy * t }
}
