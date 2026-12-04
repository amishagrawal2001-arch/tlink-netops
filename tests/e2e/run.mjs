// ═════════════════════════════════════════════════════════════════════════════
// In-app UI tests: drive the real Electron app over the Chrome DevTools
// Protocol with real mouse / keyboard events.
//
//   npm run test:e2e                 # all specs (needs `npm run build` first)
//   npm run test:e2e -- boot shapes  # only specs whose file name matches
//   npm run test:e2e -- --prod       # Angular prod mode, like installed builds
//
// Each run launches an isolated copy of the app: a throw-away profile
// folder, a mock keychain (no macOS Keychain prompt) and a fake `docker`
// first on PATH, so your real settings, passwords and Docker are never used.
// ═════════════════════════════════════════════════════════════════════════════

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { connect } from './lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = process.argv.slice(2)
const prod = args.includes('--prod')
const filters = args.filter(a => !a.startsWith('--'))
const PORT = Number(process.env.E2E_PORT || 9400 + Math.floor(Math.random() * 400))

const work = mkdtempSync(join(tmpdir(), 'netops-e2e-'))
const delayFile = join(work, 'docker-delay')
writeFileSync(delayFile, '0')
chmodSync(join(HERE, 'fakebin', 'docker'), 0o755)

// The real Electron binary (not the node_modules/.bin wrapper — killing the
// wrapper left the actual app running after every test run).
const electronBin = createRequire(import.meta.url)('electron')
const appArgs = [
    join(ROOT, 'app', 'dist', 'main.js'),
    `--user-data-dir=${join(work, 'profile')}`,
    `--remote-debugging-port=${PORT}`,
    '--use-mock-keychain', '--password-store=basic',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    ...(prod ? ['--prod-mode'] : []),
]
const env = {
    ...process.env,
    PATH: `${join(HERE, 'fakebin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`,
    FAKE_DOCKER_DELAY_FILE: delayFile,
    ELECTRON_ENABLE_LOGGING: '1',
}
const app = spawn(electronBin, appArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })
let appLog = ''
app.stdout.on('data', d => { appLog += d })
app.stderr.on('data', d => { appLog += d })

let failed = 0
let passed = 0
let cleaned = false
const cleanup = () => {
    if (cleaned) { return }
    cleaned = true
    try { app.kill('SIGKILL') } catch { /* gone */ }
    try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }
}
process.on('exit', cleanup)
for (const sig of ['SIGINT', 'SIGTERM']) { process.on(sig, () => { cleanup(); process.exit(130) }) }

try {
    const t = await connect(PORT, { delayFile })
    t.ok = (name, cond, detail = '') => {
        if (cond) { passed++ } else { failed++ }
        console.log(`${cond ? '  ✓' : '  ✗'} ${name}${detail && !cond ? `  — ${detail}` : ''}`)
    }
    const specs = readdirSync(join(HERE, 'specs')).filter(f => f.endsWith('.mjs')).sort()
        .filter(f => !filters.length || filters.some(x => f.includes(x)))
    for (const f of specs) {
        console.log(`\n${f.replace(/^\d+-/, '').replace('.mjs', '')}${prod ? ' (prod mode)' : ''}`)
        try {
            const spec = await import(pathToFileURL(join(HERE, 'specs', f)).href)
            // Prod mode strips Angular's debug helpers (window.ng), so only
            // specs that check the page itself can run there.
            if (prod && !spec.prodSafe) { console.log('  – skipped in prod mode (needs Angular debug helpers)'); continue }
            await spec.default(t)
        } catch (err) {
            failed++
            console.log(`  ✗ crashed: ${(err && err.stack) || err}`)
        }
    }
    t.close()
} catch (err) {
    failed++
    console.log(`✗ could not drive the app: ${(err && err.stack) || err}`)
    console.log(appLog.split('\n').slice(-40).join('\n'))
}
console.log(`\n${passed} passed, ${failed} failed`)
cleanup()
process.exit(failed ? 1 : 0)
