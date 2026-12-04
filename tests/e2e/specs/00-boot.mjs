// The app gets past "Loading…" and Angular bootstraps without errors.
// (v1.7.0 shipped stuck on Loading — a stylesheet reached Angular as undefined.)
import { readFileSync } from 'node:fs'

export const prodSafe = true

export default async (t) => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
    // Catch the splash before it fades: it should show the real version.
    let splash = null
    for (let i = 0; i < 80 && splash === null; i++) {
        splash = await t.ev(`(document.querySelector('.splash-version') || {}).textContent ?? null`).catch(() => null)
        if (splash === null) { await t.sleep(100) }
    }
    if (splash !== null) {
        t.ok('the splash shows the real app version', splash.trim() === `v${pkg.version}`, splash)
    }
    const up = await t.ready()
    t.ok('canvas component boots and the splash goes away', up && !(await t.ev(`!!document.querySelector('.splash-overlay')`)))
    const loading = await t.ev(`[...document.querySelectorAll('body *')].some(e => e.children.length === 0 && /^\\s*Loading…?\\s*$/.test(e.textContent) && e.getClientRects().length > 0)`)
    t.ok('no "Loading…" screen left showing', !loading)
    const boot = t.consoleErrors.filter(e => /Bootstrap error|NG0\\d+|Cannot read properties of undefined/.test(e))
    t.ok('no Angular bootstrap errors in the console', boot.length === 0, boot.join(' | ').slice(0, 300))
    const menus = await t.ev(`[...document.querySelectorAll('.netops-menubar .menu-trigger')].map(e => e.textContent.trim())`)
    t.ok('menu bar renders', menus.includes('File') && menus.includes('Simulate'), JSON.stringify(menus))
    if (await t.ev(`typeof window.ng?.getComponent === 'function'`)) {
        const blocking = await t.ev(`[...document.querySelectorAll('.splash-overlay, .license-overlay, .welcome-overlay')].filter(e => e.getClientRects().length).length`)
        t.ok('nothing covers the canvas after first-run screens are closed', blocking === 0, String(blocking))
    }
}
