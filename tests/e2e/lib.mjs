// CDP helpers shared by the in-app UI specs. See run.mjs.
import { writeFileSync } from 'node:fs'

const sleep = ms => new Promise(r => setTimeout(r, ms))

export async function connect (port, { delayFile }) {
    // Wait for the app window.
    let page
    for (let i = 0; i < 120 && !page; i++) {
        try {
            const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
            page = pages.find(p => p.type === 'page' && p.title === 'NetOps')
        } catch { /* not up yet */ }
        if (!page) { await sleep(500) }
    }
    if (!page) { throw new Error('app window never appeared') }

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    let id = 0
    const pending = new Map()
    const consoleErrors = []
    ws.onmessage = m => {
        const d = JSON.parse(m.data)
        if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return }
        if (d.method === 'Runtime.exceptionThrown') { consoleErrors.push(d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text) }
        if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
            consoleErrors.push(d.params.args.map(a => a.value ?? a.description ?? '').join(' '))
        }
    }
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
    await send('Runtime.enable')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })

    const ev = async (expr) => {
        const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
        const ex = r.result?.exceptionDetails
        if (ex) { throw new Error((ex.exception?.description ?? ex.text ?? JSON.stringify(ex)).split('\n').slice(0, 4).join('\n')) }
        return r.result?.result?.value
    }
    const MODS = { alt: 1, ctrl: 2, cmd: 4, shift: 8 }
    const CMD = process.platform === 'darwin' ? MODS.cmd : MODS.ctrl
    const VK = { ArrowRight: 39, ArrowDown: 40, ArrowLeft: 37, ArrowUp: 38, Delete: 46, ']': 221, '[': 219, '}': 221, '{': 219 }
    const key = async (k, code, mods = 0) => {
        const vk = VK[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0)
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, modifiers: mods, windowsVirtualKeyCode: vk })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, modifiers: mods, windowsVirtualKeyCode: vk })
        await sleep(60)
    }
    const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1, ...extra,
    })
    const hover = (p) => mouse('mouseMoved', p.x, p.y, { buttons: 0, button: 'none' })
    const click = async (p, mods = 0) => { await mouse('mousePressed', p.x, p.y, { modifiers: mods }); await mouse('mouseReleased', p.x, p.y, { modifiers: mods }); await sleep(80) }
    const drag = async (a, b, steps = 8, mods = 0) => {
        await mouse('mousePressed', a.x, a.y, { modifiers: mods })
        for (let i = 1; i <= steps; i++) { await mouse('mouseMoved', a.x + (b.x - a.x) * i / steps, a.y + (b.y - a.y) * i / steps, { modifiers: mods }) }
        await mouse('mouseReleased', b.x, b.y, { modifiers: mods })
        await sleep(80)
    }
    const center = sel => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)

    // The canvas component and helpers to load a topology with a reset view.
    const C = `ng.getComponent(document.querySelector('netops-canvas'))`
    // Boot: wait for the canvas, let the first-launch splash finish, then
    // close the first-run screens (license, welcome) that follow it.
    const ready = async () => {
        // Plain DOM checks only, so this also works in prod mode (no window.ng).
        let up = false
        for (let i = 0; i < 120 && !up; i++) {
            up = await ev(`!!document.querySelector('netops-canvas .netops-menubar')`).catch(() => false)
            if (!up) { await sleep(250) }
        }
        if (!up) { return false }
        for (let i = 0; i < 60; i++) {
            if (!(await ev(`!!document.querySelector('.splash-overlay')`))) { break }
            await sleep(250)
        }
        await sleep(900)   // welcome dialog opens 500 ms after the splash
        await ev(`(async () => {
            await window.netopsAPI.prefSet('welcome-seen', true)
            if (typeof window.ng?.getComponent !== 'function') { return }   // prod mode
            const c = ${C}; c.showLicenseDialog = false; c.showWelcomeDialog = false; c.cdr.detectChanges()
        })()`)
        return true
    }
    const load = async (anns = [], nodes = [], links = []) => {
        await ev(`(() => { const c = ${C};
            c.svc.importJSON(JSON.stringify({ id: 't', name: 't', nodes: ${JSON.stringify(nodes)}, links: ${JSON.stringify(links)}, annotations: ${JSON.stringify(anns)}, createdAt: '', updatedAt: '' }));
            c.showLicenseDialog = false; c.showWelcomeDialog = false; c.vpX = 0; c.vpY = 0; c.vpScale = 1; c.clearSelection(); c.selectedShapeIds.clear(); c.selectedShapeId = null; c.cdr.detectChanges(); })()`)
        await sleep(60)
    }
    // Screen position of canvas coordinate (0,0) at scale 1.
    const origin = () => ev(`(() => { const r = document.querySelector('svg.netops-svg').getBoundingClientRect(); return { x: r.left, y: r.top } })()`)
    const setDockerDelay = (sec) => writeFileSync(delayFile, String(sec))

    return {
        send, ev, key, mouse, hover, click, drag, center, sleep, load, origin, ready, setDockerDelay,
        C, CMD, MODS, consoleErrors, close: () => ws.close(),
    }
}
