// With a slow (remote) Docker the main process must keep answering IPC.
// The fake `docker` on PATH sleeps for the delay the test writes.
export const prodSafe = true

export default async (t) => {
    const { ok, ev } = t
    t.setDockerDelay(3)
    try {
        const r = await ev(`(async () => {
            const api = window.netopsAPI, out = {}
            for (const name of ['dockerListImages', 'clabCheckPrereqs', 'dockerSystemDf']) {
                const slow = api[name]()
                await new Promise(r => setTimeout(r, 300))
                const t1 = performance.now()
                await api.prefGet('device-inventory')
                out[name] = { fastMs: Math.round(performance.now() - t1), res: await slow }
            }
            return out
        })()`)
        for (const [name, v] of Object.entries(r)) {
            ok(`${name}: other requests still answer while docker is slow`, v.fastMs < 500, `${v.fastMs} ms`)
        }
        const img = r.dockerListImages.res?.images?.[0]
        ok('image list parses name and architecture', img?.name === 'alpine:latest' && img?.arch === 'amd64', JSON.stringify(r.dockerListImages.res).slice(0, 200))
    } finally {
        t.setDockerDelay(0)
    }
}
