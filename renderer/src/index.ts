import 'zone.js'
import { platformBrowserDynamic } from '@angular/platform-browser-dynamic'
import { AppModule } from './app.module'

platformBrowserDynamic()
    .bootstrapModule(AppModule)
    // Log the stack: the message alone ("Cannot read properties of
    // undefined") doesn't say which component failed to compile.
    .catch(err => console.error('Bootstrap error:', err?.stack ?? err))
