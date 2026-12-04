/**
 * The app's version, passed by the main process as the `v` query parameter
 * (app.getVersion() — package.json "version"). Empty outside Electron.
 */
export function appVersion (): string {
    try {
        return new URLSearchParams(globalThis.location?.search ?? '').get('v') ?? ''
    } catch {
        return ''
    }
}
