// Page of a public link on a bookmark: the title, the picture, the note and the address, with a button that opens the
// site in a new tab. No session: the data are the ones of the link (`msk.publicResource`), nothing else of the list. Only
// an http or https address becomes a link; every text is a DOM text node.
import '@mosaikit/plugin-api/style.css'
import './bookmarks.css'
import { connect, el, errText, type Msk, type PublicResource } from '@mosaikit/plugin-api'
import { hostOf, safeHref, safeThumbnail } from './logic.ts'
import { TEXTS, langOf } from './texts.ts'

const app = document.getElementById('app')!

async function mount(msk: Msk) {
  const t = TEXTS[langOf(undefined)]
  let res: PublicResource | undefined = msk.publicResource
  if (!res?.values) res = await msk.publicGet()
  const v = res?.values ?? {}
  const url = typeof v.url === 'string' ? v.url : ''
  const href = safeHref(url)
  const title = (typeof v.title === 'string' && v.title) || res?.title || hostOf(url) || t.title
  const note = typeof v.note === 'string' ? v.note : ''
  const picture = safeThumbnail(v.thumbnail)
  document.title = title
  app.classList.add('bk-public')
  const parts: (HTMLElement | null)[] = [
    picture ? el('div', { class: 'bk-thumb' }, el('img', { src: picture, alt: '' })) : null,
    el('h1', { class: 'bk-public-title' }, title),
    url ? el('p', { class: 'bk-public-host' }, hostOf(url)) : null,
    note ? el('p', { class: 'bk-note' }, note) : null,
    href ? el('a', { class: 'msk-btn primary', href, target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'public-open' }, t.open) : null,
  ]
  app.replaceChildren(el('div', { class: 'bk-card bk-public-card', 'data-testid': 'public-bookmark' }, ...parts.filter((x): x is HTMLElement => x !== null)))
}

connect()
  .then(mount)
  .catch((e) => {
    app.textContent = errText(e)
  })
