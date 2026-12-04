// Sweep (marquee) selection hit-testing — pure so it can be unit-tested.

import { Topology, TopologyLink, TopologyNode } from '../api/interfaces'

export interface Rect { x: number; y: number; w: number; h: number }

/**
 * The box a shape visibly occupies. Shapes are stored unrotated (x, y,
 * width, height) and drawn rotated about their centre, so a 200×10 line
 * turned 90° is stored as a horizontal bar but shows as a vertical one.
 * Snapping and hit-testing must use this box, not the stored one.
 */
export function rotatedBounds (a: { x: number; y: number; width?: number; height?: number; rotation?: number }): Rect {
    const w = a.width ?? 120
    const h = a.height ?? 80
    const deg = ((a.rotation ?? 0) % 360 + 360) % 360
    if (!deg) { return { x: a.x, y: a.y, w, h } }
    const t = deg * Math.PI / 180
    const c = Math.abs(Math.cos(t))
    const s = Math.abs(Math.sin(t))
    // Round off float noise so 90° gives exact widths (cos 90° ≈ 6e-17).
    const bw = Math.round((w * c + h * s) * 1000) / 1000
    const bh = Math.round((w * s + h * c) * 1000) / 1000
    const cx = a.x + w / 2
    const cy = a.y + h / 2
    return { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh }
}

export interface MarqueeHits { nodeIds: string[]; shapeIds: string[]; linkIds: string[] }

/**
 * - Devices: selected when the box touches them (forgiving, like draw.io).
 * - Shapes / zones: only when their visible (rotated) box is fully inside. Zones are usually large
 *   backgrounds, so "touching" would grab the zone on every sweep.
 * - Links: when their midpoint is inside the box.
 */
export function marqueeHits (
    topo: Pick<Topology, 'nodes' | 'links' | 'annotations'>,
    r: Rect,
    nodeW: (n: TopologyNode) => number,
    nodeH: (n: TopologyNode) => number,
    linkMid: (l: TopologyLink) => { x: number; y: number },
): MarqueeHits {
    const x1 = r.x + r.w
    const y1 = r.y + r.h
    const nodeIds = topo.nodes
        .filter(n => n.x + nodeW(n) > r.x && n.x < x1 && n.y + nodeH(n) > r.y && n.y < y1)
        .map(n => n.id)
    const shapeIds = (topo.annotations ?? [])
        .filter(a => {
            const b = rotatedBounds(a)
            return b.x >= r.x && b.y >= r.y && b.x + b.w <= x1 && b.y + b.h <= y1
        })
        .map(a => a.id)
    const linkIds = topo.links
        .filter(l => {
            const m = linkMid(l)
            return m.x >= r.x && m.x <= x1 && m.y >= r.y && m.y <= y1
        })
        .map(l => l.id)
    return { nodeIds, shapeIds, linkIds }
}
