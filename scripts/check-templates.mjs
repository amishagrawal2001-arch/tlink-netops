// Parse every renderer Pug template with Angular's template parser so errors
// that only surface at JIT bootstrap (unescaped "{", unclosed tags, bad
// bindings) fail in CI instead of in the running app.
//   node scripts/check-templates.mjs [dir]   → exits 1 and lists errors
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { parseTemplate } from '@angular/compiler'

const require = createRequire(import.meta.url)
const pug = require('pug')

const root = process.argv[2] ?? join(process.cwd(), 'renderer/src')
const files = []
const tsFiles = []
const walk = d => {
    for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (statSync(p).isDirectory()) { walk(p) } else if (p.endsWith('.pug')) { files.push(p) } else if (p.endsWith('.ts')) { tsFiles.push(p) }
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
    // Pug renders a bare attribute `(#ref)` as `#ref="#ref"`, which Angular
    // reads as "export the directive named #ref" and fails at runtime with
    // NG0301 the moment the component opens. Template refs need `#ref=''`.
    for (const [, name] of html.matchAll(/\s#([\w-]+)="#\1"/g)) {
        bad++
        console.log(`${relative(process.cwd(), file)}: template reference #${name} has no value — write #${name}='' (pug turns a bare #${name} into #${name}="#${name}", NG0301 at runtime)`)
    }
    const { errors } = parseTemplate(html, file, { preserveWhitespaces: false })
    if (errors?.length) {
        bad++
        for (const e of errors) { console.log(`${relative(process.cwd(), file)}: ${e.msg.split('\n')[0]}`) }
    }
}
// styleUrls: webpack.renderer.config.mjs only turns files matching
// /component\.scss/ into CSS strings. Any other .scss goes to style-loader,
// which hands Angular `undefined` and bootstrap dies in ShadowCss with
// "Cannot read properties of undefined (reading 'match')".
for (const file of tsFiles) {
    const src = readFileSync(file, 'utf8')
    const m = /styleUrls\s*:\s*\[([^\]]*)\]/.exec(src)
    if (!m) { continue }
    for (const [, url] of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) {
        const where = `${relative(process.cwd(), file)}: styleUrls '${url}'`
        if (!existsSync(resolve(dirname(file), url))) { bad++; console.log(`${where} does not exist`) } else if (url.endsWith('.scss') && !/component\.scss/.test(url)) {
            bad++
            console.log(`${where} must be named *.component.scss or the build loads it as a global style and Angular gets undefined`)
        }
    }
}

console.log(`checked ${files.length} templates, ${bad} with errors`)
process.exit(bad ? 1 : 0)
