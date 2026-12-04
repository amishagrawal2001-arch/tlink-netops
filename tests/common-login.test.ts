// Device Mapper "Common login" — one login for every device without its own.

jest.mock('@angular/core', () => {
    const noopDecorator = () => (target: any) => target
    const noopProp = () => () => undefined
    class EventEmitter<T> { emit (_v: T) { /* noop */ } }
    return {
        Injectable: noopDecorator, Component: noopDecorator,
        Input: noopProp, Output: noopProp, ViewChild: noopProp,
        EventEmitter, ChangeDetectionStrategy: { OnPush: 0 }, ViewEncapsulation: { None: 2 },
        ChangeDetectorRef: class {},
    }
})

// eslint-disable-next-line import/first
import { DeviceMapperComponent } from '../renderer/src/components/device-mapper.component'
// eslint-disable-next-line import/first
import { credentialStore } from '../renderer/src/services/credential-store'
// eslint-disable-next-line import/first
import { resolveSshCredentials } from '../renderer/src/services/inventory-creds'

// The component reads window.netopsAPI on construction; prefs are in-memory here.
;(globalThis as any).window = (globalThis as any).window ?? { netopsAPI: { prefGet: async () => null, prefSet: async () => undefined } }

function mapper (): any {
    const cmp: any = new (DeviceMapperComponent as any)({ markForCheck () {} }, {}, {})
    cmp.discoveredDevices = [
        { hostname: 'own', mgmtIp: '10.0.0.1', sshUsername: 'alice', sshPassword: 'a' },
        { hostname: 'bare', mgmtIp: '10.0.0.2' },
    ]
    return cmp
}

describe('common login', () => {
    beforeEach(() => { credentialStore.profiles = [] })

    it('saving creates the default profile; devices without a login fall back to it', async () => {
        const cmp = mapper()
        expect(cmp.allInventoryHasCreds).toBe(false)
        cmp.commonUser = ' admin '
        cmp.commonPass = 'secret'
        await cmp.saveCommonLogin()
        expect(credentialStore.profiles).toEqual([expect.objectContaining({ username: 'admin', password: 'secret', isDefault: true })])
        expect(cmp.hasCommonLogin).toBe(true)
        expect(cmp.allInventoryHasCreds).toBe(true)
        expect(cmp.devicesUsingCommon).toBe(1)
        expect(cmp._fallbackLogin()).toEqual({ username: 'admin', password: 'secret' })
    })

    it('a login typed in the Discover form overrides the common one for that run', async () => {
        const cmp = mapper()
        cmp.commonUser = 'admin'; cmp.commonPass = 'secret'
        await cmp.saveCommonLogin()
        cmp.discoveryForm.username = 'ops'; cmp.discoveryForm.password = 'x'
        expect(cmp._fallbackLogin()).toEqual({ username: 'ops', password: 'x' })
    })

    it('updates the existing default profile instead of adding another', async () => {
        credentialStore.profiles = [{ id: 'p', name: 'Lab', username: 'old', password: 'o', isDefault: true }]
        const cmp = mapper()
        cmp.commonUser = 'new'; cmp.commonPass = 'n'
        await cmp.saveCommonLogin()
        expect(credentialStore.profiles).toEqual([{ id: 'p', name: 'Lab', username: 'new', password: 'n', isDefault: true }])
    })

    it('clearing keeps the profile but stops it being the default', async () => {
        credentialStore.profiles = [{ id: 'p', name: 'Lab', username: 'u', password: 'p', isDefault: true }]
        const cmp = mapper()
        await cmp.clearCommonLogin()
        expect(credentialStore.profiles[0].isDefault).toBe(false)
        expect(cmp.hasCommonLogin).toBe(false)
    })

    it('topology nodes: own login wins, otherwise the common (default) login', () => {
        const profiles = [{ id: 'c', name: 'Common login', username: 'admin', password: 'secret', isDefault: true }]
        const own = resolveSshCredentials({ label: 'a', mgmtIp: '', sshUsername: 'alice', sshPassword: 'a' }, [], profiles)
        const bare = resolveSshCredentials({ label: 'b', mgmtIp: '', sshUsername: '', sshPassword: '' }, [], profiles)
        expect([own.username, own.source]).toEqual(['alice', 'node'])
        expect([bare.username, bare.source]).toEqual(['admin', 'profile'])
    })

    it('labels where each device\'s login comes from', async () => {
        const cmp = mapper()
        const own = { sshUsername: 'alice', sshPassword: 'a' }
        const bare = {}
        const sameUser = { sshUsername: 'admin' }
        const otherUser = { sshUsername: 'root' }
        expect([own, bare, sameUser, otherUser].map(d => cmp.loginSource(d))).toEqual(['own', 'none', 'none', 'none'])
        cmp.commonUser = 'admin'; cmp.commonPass = 'secret'
        await cmp.saveCommonLogin()
        expect([own, bare, sameUser, otherUser].map(d => cmp.loginSource(d))).toEqual(['own', 'common', 'common', 'mixed'])
        expect(cmp.loginTitle(otherUser)).toContain('"root" with the common password')
        cmp.discoveredDevices = [own, bare, otherUser]
        expect(cmp.loginCounts).toEqual({ own: 1, common: 1, mixed: 1, none: 0 })
    })
})
