import { execFileSync } from 'child_process'
import { join } from 'path'

// Angular templates are only compiled at JIT bootstrap in the running app,
// so a stray "{" or unclosed tag passes every unit test and then blanks the
// window. Parse them all here.
describe('renderer templates', () => {
    it('every Pug template parses with the Angular compiler', () => {
        const root = join(__dirname, '..')
        let out = ''
        try {
            out = execFileSync(process.execPath, [join(root, 'scripts/check-templates.mjs')], { cwd: root, encoding: 'utf8' })
        } catch (e: any) {
            throw new Error(`Template errors:\n${e.stdout ?? e.message}`)
        }
        expect(out).toMatch(/0 with errors/)
    }, 60000)
})
