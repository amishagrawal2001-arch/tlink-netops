import 'zone.js'
import { enableProdMode } from '@angular/core'
import { platformBrowserDynamic } from '@angular/platform-browser-dynamic'
import { AppModule } from './app.module'

// The main process adds ?prod=1 for installed builds (see useAngularProdMode).
// Dev mode doubles every change-detection pass, which is felt when dragging.
if (new URLSearchParams(location.search).get('prod') === '1') { enableProdMode() }

platformBrowserDynamic()
    .bootstrapModule(AppModule)
    // Log the stack: the message alone ("Cannot read properties of
    // undefined") doesn't say which component failed to compile.
    .catch(err => console.error('Bootstrap error:', err?.stack ?? err))
