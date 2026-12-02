// Parse every renderer Pug template with Angular's template parser so errors
// that only surface at JIT bootstrap (unescaped "{", unclosed tags, bad
// bindings) fail in CI instead of in the running app.
//   node scripts/check-templates.mjs [dir]   → exits 1 and lists errors
import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createRequire } from 'node:module'
import { parseTemplate } from '@angular/compiler'

const require = createRequire(import.meta.url)
const pug = require('pug')

const root = process.argv[2] ?? join(process.cwd(), 'renderer/src')
const files = []
const walk = d => {
    for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (statSync(p).isDirectory()) { walk(p) } else if (p.endsWith('.pug')) { files.push(p) }
    }
}
walk(root)

let bad = 0
for (const file of files) {
    let html
    try {
        html = pug.renderFile(file, { pretty: true })
    } catch (e) {
        bad++
        console.log(`${relative(process.cwd(), file)}: pug: ${e.message.split('\n')[0]}`)
        continue
    }
    const { errors } = parseTemplate(html, file, { preserveWhitespaces: false })
    if (errors?.length) {
        bad++
        for (const e of errors) { console.log(`${relative(process.cwd(), file)}: ${e.msg.split('\n')[0]}`) }
    }
}
console.log(`checked ${files.length} templates, ${bad} with errors`)
process.exit(bad ? 1 : 0)
