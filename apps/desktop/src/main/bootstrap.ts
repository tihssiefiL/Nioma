import { join } from 'node:path'
import { app } from 'electron'

// Must run before any other module touches app paths or safeStorage.
app.setName('Nioma')
app.setPath('userData', join(app.getPath('appData'), 'Nioma'))
