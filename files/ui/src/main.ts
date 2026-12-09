import '@mosaikit/plugin-api/style.css'
import './app.css'
import { connect, errText, watchTableScroll } from '@mosaikit/plugin-api'
import { FileManager } from './app.ts'
import { followHost, t } from './i18n.ts'
import { SharePage, sharingTarget } from './sharepage.ts'

const app = document.getElementById('app')!

connect()
  .then((msk) => {
    followHost(msk)
    watchTableScroll()
    // the Share button of the shell opens `sharing?resource=<id>` (`[ui] share_page`): the table of shares, not the files
    const target = sharingTarget(msk.at)
    if (target) {
      void new SharePage(app, msk, target).start()
      return
    }
    const fm = new FileManager(app, msk)
    window.addEventListener('pagehide', () => fm.dispose())
  })
  .catch((e) => {
    app.textContent = t('Could not start the UI of the plugin: {error}', { error: errText(e) })
  })
