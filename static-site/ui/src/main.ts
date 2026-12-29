// UI of the Sites plugin (static sites).
//
// A site is a zip with an index.html. The CRUD record (`sites`) keeps its name,
// description and the data of the upload (zip, start page, files, bytes); the
// files are in the content area of the resource (permission `content`): the host
// extracts the zip with `msk.content.upload(id, zip)`, which replaces the whole
// content, and "Open" asks with `msk.content.url(id)` for a temporary URL of the
// start page on the origin of the contents, shown in a sandboxed iframe.
// Deleting the row, the server deletes the files too.
// A site is a zip. Sites made by web address (an older version) are no longer created: they live in
// Bookmarks now. The ones that exist stay in the list, open in a new tab, and can be downloaded in the import
// format of Bookmarks (a banner offers it) until they are deleted. Every site has a thumbnail: uploaded by
// the person, else a placeholder. It is kept in the record as a small `data:` image (`thumbnail`).
// Flows: list (cards or table) / new (name + zip or address) / edit / open / share /
// delete, respecting the `my_level` of every row
// (read = Open; write = also Edit; manage = also Share and Delete).

import '@mosaikit/plugin-api/style.css'
import './sites.css'
import { appCover, appHue, clampedText, connect, dialog, downloadCsv, emptyState, filteredEmpty, pageBody, pageHead, type Msk, type Row, type SiteInfo } from '@mosaikit/plugin-api'
import { h, errText } from './dom.ts'
import { bookmarkRows, BOOKMARKS_HEADER } from './tobookmarks.ts'
import { followHost, plural, reloadIfStale, t } from './i18n.ts'
import { LIMITS, hasIndexHtml, inspectZip, zipEntries, zipEntryNames, type ZipReport } from './zipnames.ts'

const RESOURCE = 'sites' // name of the resource in the manifest

const app = document.getElementById('app')!

connect()
  .then(mount)
  .catch((e) => {
    app.textContent = t('Could not start the UI of the plugin: {error}', { error: errText(e) })
  })

type View = 'list' | 'edit' | 'show'

function valOf(row: Row | undefined | null, k: string): string {
  const v = row?.values ? row.values[k] : null
  return v == null ? '' : String(v)
}
const canWrite = (r: Row) => r.my_level === 'write' || r.my_level === 'manage'
const canManage = (r: Row) => r.my_level === 'manage'
/** A site made by web address with an older version: it is kept, not created any more. */
const isWeb = (r: Row) => !!valOf(r, 'url')
const hasSite = (r: Row) => !!valOf(r, 'entry') || isWeb(r)
const thumbOf = (r: Row) => {
  const v = valOf(r, 'thumbnail')
  // only an image the plugin wrote itself (a data: address) is ever shown
  return /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : ''
}
const IMG = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/
/** The logo of a site (a data: image the plugin wrote), or ''. */
const logoOf = (r: Row) => {
  const v = valOf(r, 'logo')
  return IMG.test(v) ? v : ''
}
/** The background colour of the logo (#rrggbb), or ''. */
const HEX = /^#[0-9a-fA-F]{6}$/
const logoBgOf = (r: Row) => {
  const v = valOf(r, 'logo_bg')
  return HEX.test(v) ? v : ''
}
/** A colour for a name: the same name always gets the same hue. */
const hueOf = (name: string) => [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7)
const hostOf = (u: string) => {
  try {
    return new URL(u).host
  } catch {
    return u
  }
}

/** A picture reduced to a thumbnail (at most 480 px wide, JPEG): small enough to live in the record. */
async function toThumbnail(src: Blob | string): Promise<string> {
  // a data: address is decoded here (the CSP of the plugin does not allow fetch on it)
  let blob: Blob
  if (typeof src === 'string') {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(src)
    if (!m) throw new Error('image')
    const bin = atob(m[2])
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    blob = new Blob([bytes], { type: m[1] })
  } else blob = src
  const bmp = await createImageBitmap(blob)
  const w = Math.min(480, bmp.width)
  const hgt = Math.max(1, Math.round((bmp.height * w) / bmp.width))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = hgt
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, w, hgt)
  ctx.drawImage(bmp, 0, 0, w, hgt)
  bmp.close()
  return canvas.toDataURL('image/jpeg', 0.8)
}

/** A picture reduced to a logo (at most 128 px on the longer side, keeps transparency): small enough to live in the record. */
async function toLogo(src: Blob): Promise<string> {
  const bmp = await createImageBitmap(src)
  const k = Math.min(1, 128 / Math.max(bmp.width, bmp.height))
  const w = Math.max(1, Math.round(bmp.width * k))
  const hgt = Math.max(1, Math.round(bmp.height * k))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = hgt
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas')
  ctx.drawImage(bmp, 0, 0, w, hgt)
  bmp.close()
  // webp where the browser can write it (transparent and small), else png
  return canvas.toDataURL('image/webp', 0.9)
}

const VIEW_KEY = 'msks.view'
function savedView(): 'cards' | 'table' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : 'cards'
  } catch {
    return 'cards'
  }
}

function fmtSize(v: unknown): string {
  if (v === '' || v == null) return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

function fmtDate(iso: string | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (x: number) => (x < 10 ? '0' : '') + x
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// The site that is open and its view, kept for the session: a change of language loads this page again
// (the UI is built once), and the site opens again where it was.
const OPEN_KEY = 'msks.open'
type OpenSite = { id: string; hash: string }
function readOpen(): OpenSite | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(OPEN_KEY) ?? 'null')
    return v && typeof v.id === 'string' ? { id: v.id, hash: typeof v.hash === 'string' ? v.hash : '' } : null
  } catch {
    return null
  }
}
function writeOpen(v: OpenSite | null) {
  try {
    if (v) sessionStorage.setItem(OPEN_KEY, JSON.stringify(v))
    else sessionStorage.removeItem(OPEN_KEY)
  } catch {
    /* not kept */
  }
}

function mount(msk: Msk) {
  followHost(msk, () => state.view === 'show')   // a site that is open changes language by itself
  const restore = readOpen()
  const crud = msk.crud(RESOURCE)
  const NO_INDEX = t('the zip does not contain an index.html file')

  const state = {
    rows: [] as Row[],
    view: 'list' as View,
    editId: null as string | null, // id of the row in edit/show; null = new site
    file: null as File | null, // zip chosen in the form
    filter: '',
    busy: false,
    siteUrl: '',
    layout: savedView(),
    // thumbnail of the form: undefined = as it is, null = removed, a data: address = new
    thumb: undefined as string | null | undefined,
    // logo of the form, same convention
    logo: undefined as string | null | undefined,
    // background of the logo: undefined = as it is, null = removed, #rrggbb = new
    logoBg: undefined as string | null | undefined,
  }

  // ---------- DOM ----------

  const filter = h('input', { type: 'search', class: 'msk-filter', placeholder: t('Filter…'), 'aria-label': t('Filter the sites') })
  const btnNew = h('button', { type: 'button', class: 'msk-btn' }, t('＋ New site'))
  btnNew.hidden = !msk.can('create')
  const btnCards = h('button', { type: 'button', class: 'msk-btn ghost', 'aria-label': t('Cards'), title: t('Cards') }, '▦')
  const btnTable = h('button', { type: 'button', class: 'msk-btn ghost', 'aria-label': t('List'), title: t('List') }, '☰')
  const layoutSwitch = h('span', { class: 'layoutswitch', role: 'group', 'aria-label': t('View') }, btnCards, btnTable)
  const cards = h('div', { class: 'cards' })
  const rowcount = h('span', { class: 'msk-count' })
  const listMsg = h('div', { class: 'msg', role: 'status' })
  const rows = h('div', { class: 'frows' })
  const emptyBox = h('div', { class: 'msk-emptybox' })
  emptyBox.hidden = true
  const listBody = pageBody(cards, rows, emptyBox, listMsg)
  listBody.classList.add('msk-tablebody')
  // the sites by address (an older version) can move to Bookmarks
  const moveText = h('span', { class: 'movetext' })
  const btnMove = h('button', { type: 'button', class: 'msk-btn mini', 'data-testid': 'move-to-bookmarks' }, t('⤓ Download for Bookmarks'))
  const moveBanner = h(
    'div',
    { class: 'movebanner', role: 'status', 'data-testid': 'move-banner' },
    h('div', { class: 'movewords' }, moveText, h('span', { class: 'movehint' }, t('Sites by address are now made in Bookmarks. The file keeps the name, description, address and thumbnail; sharing is not copied. In Bookmarks press Import and choose it. Here they stay, opening in a new tab, until you delete them.'))),
    btnMove,
  )
  moveBanner.hidden = true
  const listView = h(
    'div',
    { class: 'listview' },
    // the header and the filter never scroll (the same header as the pages of Mosaikit); the sites do
    pageHead({ title: t('Sites'), sub: rowcount, filters: [layoutSwitch, filter], actions: [btnNew] }),
    moveBanner,
    listBody,
  )

  const btnBack = h('button', { type: 'button', class: 'msk-btn ghost' }, t('⬅ List of sites'))
  const svTitle = h('span', { class: 'sv-title' })

  const inName = h('input', { id: 'msks-name', type: 'text', placeholder: t('e.g. Project documentation') })
  const inDesc = h('textarea', { id: 'msks-desc', rows: '3', placeholder: t('What the site is for (optional)') })
  const inZip = h('input', { type: 'file', accept: '.zip,application/zip,application/x-zip-compressed' })
  const fname = h('span', { class: 'fname' })
  const sub_ = h('span', { class: 'sub' }, t('drag the zip here or click to choose it'))
  const drop = h(
    'label',
    { class: 'drop' },
    inZip,
    h('span', { class: 'big' }, '📦'),
    fname,
    sub_,
  )
  const zipReq = h('b', { class: 'req' }, '*')
  // an older site by address: its address is shown, not edited (it moves to Bookmarks)
  const legacyAddr = h('code', {})
  const legacyRow = h('div', { class: 'frow' }, h('label', {}, t('Address')), legacyAddr, h('div', { class: 'hint' }, t('A site by address opens in a new tab. Move it to Bookmarks to show it inside the page.')))
  const inThumb = h('input', { id: 'msks-thumb', type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif' })
  const thumbPrev = h('img', { class: 'thumbprev', alt: '' })
  const btnThumbClear = h('button', { type: 'button', class: 'msk-btn ghost mini' }, t('Remove'))
  const thumbRow = h(
    'div',
    { class: 'frow' },
    h('label', { for: 'msks-thumb' }, t('Thumbnail')),
    h('div', { class: 'thumbline' }, thumbPrev, inThumb, btnThumbClear),
    h('div', { class: 'hint' }, t('Optional. Without one, a placeholder is shown.')),
  )
  const inLogo = h('input', { id: 'msks-logo', type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif' })
  const logoPrev = h('img', { class: 'logoprev', alt: '' })
  const btnLogoClear = h('button', { type: 'button', class: 'msk-btn ghost mini' }, t('Remove'))
  const inLogoBg = h('input', { id: 'msks-logobg', type: 'color', value: '#ffffff', class: 'logobg' })
  const btnLogoBgClear = h('button', { type: 'button', class: 'msk-btn ghost mini' }, t('No background'))
  const logoRow = h(
    'div',
    { class: 'frow' },
    h('label', { for: 'msks-logo' }, t('Logo')),
    h('div', { class: 'thumbline' }, logoPrev, inLogo, btnLogoClear),
    h('div', { class: 'thumbline' }, h('label', { for: 'msks-logobg' }, t('Logo background')), inLogoBg, btnLogoBgClear),
    h('div', { class: 'hint' }, t('Optional. Shown in the top bar, with the name, while the site is open. Without one, a default logo is shown.')),
  )
  const zipHint = h('div', { class: 'hint' })
  // what the zip would do as a site, shown as soon as it is chosen or dropped
  const zipReport = h('div', { class: 'zrep', 'aria-live': 'polite', 'data-testid': 'zip-report' })
  zipReport.hidden = true
  const zipRow = h('div', { class: 'frow' }, h('label', {}, t('Zip archive') + ' ', zipReq), drop, zipReport, zipHint)
  const btnSave = h('button', { type: 'button', class: 'msk-btn' }, t('💾 Save'))
  const btnCancel = h('button', { type: 'button', class: 'msk-btn ghost' }, t('Cancel'))
  const formMsg = h('div', { class: 'msg', role: 'status' })
  const siteForm = h(
    'div',
    { class: 'siteform' },
    h('div', { class: 'frow required' }, h('label', { for: 'msks-name' }, t('Name') + ' ', h('b', { class: 'req' }, '*')), inName),
    h('div', { class: 'frow' }, h('label', { for: 'msks-desc' }, t('Description')), inDesc),
    zipRow,
    legacyRow,
    thumbRow,
    logoRow,
    formMsg,
  )
  // the form lives in a modal: the body scrolls, the buttons stay in the fixed footer
  let editDialog: { el: HTMLDialogElement; close: () => void } | null = null
  const sframe = h('iframe', {
    class: 'sframe',
    title: t('Static site'),
    sandbox: 'allow-scripts allow-forms allow-popups allow-modals allow-downloads',
  })
  // Language and theme of Mosaikit reach a site of ours by postMessage, with the envelope of the
  // plugins: { msk: 1, event: "context", data: { lang, mode } }. The site says { msk: 1, event: "ready" }
  // when it can listen; they also go in the address (?lang=&theme=), so the first paint is right.
  const siteContext = () => ({ lang: msk.context?.lang ?? 'it', mode: msk.context?.mode ?? 'dark' })
  const sendContext = () => sframe.contentWindow?.postMessage({ msk: 1, event: 'context', data: siteContext() }, '*')
  window.addEventListener('message', (e) => {
    if (e.source !== sframe.contentWindow || e.data?.msk !== 1) return
    if (e.data.event === 'ready') sendContext()
    // the view of the site, to open it again where it was
    if (e.data.event === 'state' && typeof e.data.data?.hash === 'string' && state.view === 'show' && state.editId) {
      writeOpen({ id: state.editId, hash: e.data.data.hash })
    }
  })
  msk.onContext(() => sendContext())
  const withContext = (url: string, hash = '') => {
    const u = new URL(url, location.href)
    const c = siteContext()
    u.searchParams.set('lang', c.lang)
    u.searchParams.set('theme', c.mode)
    u.hash = hash
    return u.toString()
  }
  const editbar = h('div', { class: 'editbar' }, btnBack, svTitle)
  const siteView = h('div', { class: 'siteview' }, editbar, sframe)

  app.classList.add('msks')
  app.replaceChildren(listView, siteView)

  function msg(t: string, which: 'list' | 'form' = 'list', isErr = false) {
    const m = which === 'form' ? formMsg : listMsg
    m.textContent = t
    m.classList.toggle('err', isErr)
  }
  const findRow = (id: string | null) => (id == null ? undefined : state.rows.find((r) => r.id === id))

  // ---------- list ----------

  /** The thumbnail of a site, or its placeholder (the cover of the Home for the app). */
  function thumbEl(r: Row, cls: string) {
    const src = thumbOf(r)
    if (src) return h('img', { class: cls, src, alt: '', loading: 'lazy' })
    return appCover(appHue('com.mosaikit.static-site'), ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'], cls)
  }

  function renderRows() {
    const f = state.filter.trim().toLowerCase()
    const shown = state.rows.filter((r) => {
      if (!f) return true
      return [valOf(r, 'name'), valOf(r, 'description'), valOf(r, 'entry'), valOf(r, 'zip_name'), valOf(r, 'url'), r.owner_name ?? ''].some((v) =>
        v.toLowerCase().includes(f),
      )
    })
    const byAddress = state.rows.filter(isWeb).length
    moveBanner.hidden = byAddress === 0
    moveText.textContent = byAddress ? plural(byAddress, 'site by address can move to Bookmarks', 'sites by address can move to Bookmarks') : ''
    rowcount.textContent = shown.length === 1 ? t('1 site') : t('{n} sites', { n: shown.length })
    const asCards = state.layout === 'cards'
    cards.hidden = !asCards
    rows.hidden = asCards
    btnCards.setAttribute('aria-pressed', String(asCards))
    btnTable.setAttribute('aria-pressed', String(!asCards))
    btnCards.classList.toggle('on', asCards)
    btnTable.classList.toggle('on', !asCards)
    const emptyText = state.rows.length ? t('no site matches the filter') : t('no site: create one with ＋ New site')
    emptyBox.hidden = shown.length > 0
    if (!shown.length) {
      const newApp = h('button', { type: 'button', class: 'msk-btn ghost' }, t('＋ New site'))
      newApp.addEventListener('click', () => btnNew.click())
      emptyBox.replaceChildren(
        state.rows.length
          ? filteredEmpty(emptyText, t('Clear filters'), () => {
              filter.value = ''
              filter.dispatchEvent(new Event('input'))
            })
          : emptyState({ art: 'apps', title: t('No sites yet'), text: t('Publish a static site from a zip archive.'), actions: btnNew.hidden ? [] : [newApp] }),
      )
      cards.hidden = true
      rows.hidden = true
      cards.replaceChildren()
      rows.replaceChildren()
      return
    }
    cards.replaceChildren(...shown.map((r) => spotCard(r)))
    rows.replaceChildren(...shown.map(listRow))
  }

  /** The logo of a site, or its first letter on a colour of the name. */
  function logoEl(r: Row, cls: string) {
    const src = logoOf(r)
    if (src) {
      const bg = logoBgOf(r)
      return h('img', { class: cls + ' logoimg', src, alt: '', ...(bg ? { style: `--logobg: ${bg}` } : {}) })
    }
    const name = valOf(r, 'name')
    return h('span', { class: cls, 'aria-hidden': 'true', style: `--hue: ${hueOf(name)}` }, (name.trim()[0] ?? '·').toUpperCase())
  }

  function openButton(r: Row) {
    const open = h('button', { type: 'button', class: 'cardthumb', 'aria-label': t('Open the site') + ': ' + valOf(r, 'name'), disabled: !hasSite(r) }, thumbEl(r, 'thumb'))
    open.addEventListener('click', () => void openShow(r.id))
    return open
  }
  // only a site by address shows where it points; a zip site has no start page to show
  const whereOf = (r: Row) => (isWeb(r) ? hostOf(valOf(r, 'url')) : '')
  const tagsOf = (r: Row) => h('div', { class: 'cardtags' }, ...badges(r).filter((x) => x && !(r.shared && x.textContent === t('shared'))))
  const descOf = (r: Row) => {
    const desc = valOf(r, 'description').trim()
    return desc ? clampedText('div', desc, 'carddesc') : null
  }

  /** The card: the picture in a frame, the logo with the name, and a light that follows the pointer. */
  function spotCard(r: Row) {
    const corner = h('span', { class: 'cardcorner' }, r.shared ? h('span', { class: 'msk-badge cardvis' }, t('shared')) : null)
    const el = h(
      'article',
      { class: 'card spot', 'data-site': valOf(r, 'name'), style: `--hue: ${hueOf(valOf(r, 'name'))}` },
      h(
        'div',
        { class: 'spotin' },
        h('div', { class: 'cardpic' }, openButton(r), corner),
        h(
          'div',
          { class: 'cardbody' },
          h('div', { class: 'spothead' }, appIconEl(), h('h3', { class: 'cardname' }, hasSite(r) ? nameLink(r) : valOf(r, 'name'))),
          whereOf(r) ? h('div', { class: 'cardmeta mono', title: whereOf(r) }, whereOf(r)) : null,
          descOf(r),
          tagsOf(r),
        ),
        h('div', { class: 'cardfoot' }, r.owner_name ? h('span', { class: 'msk-badge cardowner', title: t('Owner') }, r.owner_name) : h('span', { class: 'cardmeta' }, fmtDate(r.updated_at).slice(0, 10)), cardButtons(r)),
      ),
    )
    el.addEventListener('pointermove', (ev) => {
      const b = el.getBoundingClientRect()
      el.style.setProperty('--mx', ev.clientX - b.left + 'px')
      el.style.setProperty('--my', ev.clientY - b.top + 'px')
    })
    return el
  }

  /** A row of the list: logo, name, where it starts, size and date, the pills and the actions. */
  function listRow(r: Row) {
    const meta = [whereOf(r), valOf(r, 'size') ? fmtSize(r.values.size) : '', fmtDate(r.updated_at).slice(0, 10)].filter(Boolean).join(' · ')
    return h(
      'article',
      { class: 'frow data-row', 'data-site': valOf(r, 'name') },
      logoEl(r, 'rowlogo'),
      h(
        'div',
        { class: 'rowtext' },
        h('div', { class: 'rowname' }, h('h3', { class: 'cardname' }, hasSite(r) ? nameLink(r) : valOf(r, 'name')), ...badges(r).filter((x): x is HTMLSpanElement => !!x)),
        valOf(r, 'description').trim() ? h('div', { class: 'rowdesc' }, valOf(r, 'description').trim().split('\n')[0] ?? '') : null,
        h('small', { class: 'rowmeta', title: meta }, meta),
      ),
      r.owner_name ? h('span', { class: 'msk-badge rowowner', title: t('Owner') }, r.owner_name) : null,
      cardButtons(r),
    )
  }

  function nameLink(r: Row) {
      const a = h('a', { class: 'open', href: '#', title: t('Open the site') }, valOf(r, 'name'))
      a.addEventListener('click', (ev) => {
        ev.preventDefault()
        void openShow(r.id)
      })
      return a
  }
  function badges(r: Row) {
    return [
      isWeb(r) ? h('span', { class: 'msk-badge' }, t('web')) : null,
      r.shared ? h('span', { class: 'msk-badge acc' }, t('shared')) : null,
      r.my_level === 'read' ? h('span', { class: 'msk-badge' }, t('read only')) : null,
    ]
  }
  // line icons (24x24, drawn with the colour of the text), made as nodes: no markup from strings
  const ICONS: Record<string, string[]> = {
    app: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'],
    open: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
    edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
    share: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M22 21v-2a4 4 0 0 0-3-3.9', 'M16 3.1a4 4 0 0 1 0 7.8'],
    del: ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M10 11v6', 'M14 11v6'],
  }
  /** The icon of the app, before the name of the card (as in the Home). */
  function appIconEl(): SVGElement {
    const el = icon('app')
    el.setAttribute('width', '16')
    el.setAttribute('height', '16')
    el.setAttribute('class', 'spotapp')
    el.setAttribute('aria-hidden', 'true')
    return el
  }
  function icon(kind: string): SVGElement {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) el.setAttribute(k, v)
    for (const d of ICONS[kind] ?? []) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', d)
      el.append(p)
    }
    return el
  }
  /** The buttons of the foot of a card: icons only, each with its name as tooltip and accessible name. */
  function cardButtons(r: Row): HTMLElement {
    const wrap = h('span', { class: 'cardbtns' })
    const btn = (kind: string, label: string, fn: () => void, disabled = false, danger = false) => {
      const b = h('button', { type: 'button', class: 'cardico' + (danger ? ' danger' : ''), title: label, 'aria-label': label + ': ' + valOf(r, 'name'), disabled }, icon(kind))
      b.addEventListener('click', fn)
      wrap.append(b)
    }
    if (canWrite(r)) btn('edit', t('Edit'), () => openEdit(r.id))
    if (canManage(r)) btn('share', t('Share'), () => void share(r.id))
    if (canManage(r)) btn('del', t('Delete'), () => void del(r.id), false, true)
    return wrap
  }
  async function load() {
    try {
      const r = await crud.list()
      state.rows = r.rows || []
      renderRows()
    } catch (e) {
      msg(errText(e), 'list', true)
    }
  }

  // ---------- change of view ----------

  function showView(view: View) {
    state.view = view
    // the form is a modal over the list
    listView.hidden = view === 'show'
    siteView.hidden = view !== 'show'
    app.classList.toggle('show', view === 'show')
    if (view !== 'edit') editDialog?.close()
    sframe.hidden = view !== 'show'
    // viewing a site: no bar of its own, the frame fills the area under the navbar; the way back is the
    // back button of the contextual band (the list row keeps Open, Edit, Share and Delete)
    editbar.hidden = view === 'show'
    if (view === 'show') {
      // the name and the logo of the site take the place of the search bar, with the back button
      const open = state.editId ? findRow(state.editId) : undefined
      const logo = open ? valOf(open, 'logo') : ''
      msk.band.set({
        back: { label: t('Back to the list of sites'), onClick: backToList },
        identity: { name: (open && valOf(open, 'name')) || t('Static site'), ...(logo ? { logo } : {}) },
      })
    } else {
      msk.band.reset()
    }
    if (view === 'list') reloadIfStale()
    if (view !== 'show') {
      writeOpen(null)
      sframe.src = 'about:blank'
      state.siteUrl = ''
    }
  }

  function showLogoBg(bg: string) {
    if (bg) inLogoBg.value = bg
    logoPrev.style.background = bg
    btnLogoBgClear.hidden = !bg
  }
  function showLogo(src: string) {
    logoPrev.hidden = !src
    if (src) logoPrev.src = src
    else logoPrev.removeAttribute('src')
    btnLogoClear.hidden = !src
  }

  function showThumb(src: string) {
    thumbPrev.hidden = !src
    if (src) thumbPrev.src = src
    else thumbPrev.removeAttribute('src')
    btnThumbClear.hidden = !src
  }

  // the report of the zip that is chosen: refused before the upload, with the reason, instead of after it
  let inspected: ZipReport | null = null
  let inspectSeq = 0
  const limitText = (n: number) => fmtSize(n)
  function problemText(p: ZipReport['problems'][number]): string {
    switch (p) {
      case 'type':
        return t('The file must be a .zip archive.')
      case 'zipbig':
        return t('The zip is larger than {size}.', { size: limitText(LIMITS.zip) })
      case 'unpackedbig':
        return t('The site would be larger than {size} once unpacked.', { size: limitText(LIMITS.unpacked) })
      case 'empty':
        return t('The zip has no files.')
      case 'noindex':
        return t('The zip does not contain an index.html file.')
      case 'unsafe':
        return t('Some paths in the zip lead outside the site folder.')
    }
  }
  function warningText(w: ZipReport['warnings'][number], r: ZipReport): string {
    switch (w) {
      case 'junk':
        return t('System files (__MACOSX, .DS_Store) are ignored.')
      case 'nested':
        return t('The index.html is inside a folder ({entry}): it is used as the start page.', { entry: r.entry ?? '' })
      case 'bigfile':
        return t('A file is larger than {size}: the site may load slowly.', { size: limitText(LIMITS.file) })
    }
  }

  function renderReport(file: File, r: ZipReport | null, readable: boolean) {
    zipReport.replaceChildren()
    zipReport.hidden = false
    if (!r) return
    const bad = r.problems.length > 0
    const head = h('div', { class: `zr-head ${bad ? 'bad' : 'ok'}` }, h('span', { class: 'zr-mark', 'aria-hidden': 'true' }, bad ? '✕' : '✓'))
    if (bad) head.append(h('span', {}, problemText(r.problems[0]!)))
    else if (!readable) head.append(h('span', {}, t('The zip could not be read here: the server will check it.')))
    else head.append(h('span', {}, t('Ready: {n} files, {size}. The site opens on {entry}.', { n: r.files, size: fmtSize(r.bytes), entry: r.entry ?? 'index.html' })))
    zipReport.append(head)
    for (const p of r.problems.slice(1)) zipReport.append(h('p', { class: 'zr-line bad' }, problemText(p)))
    for (const w of r.warnings) zipReport.append(h('p', { class: 'zr-line warn' }, warningText(w, r)))
    if (r.top.length) {
      const max = Math.max(...r.top.map((x) => x.bytes), 1)
      const list = h('ul', { class: 'zr-top' })
      for (const x of r.top) {
        const bar = h('span', { class: 'zr-bar' }, h('i', {}))
        ;(bar.firstElementChild as HTMLElement).style.width = `${Math.max(3, Math.round((x.bytes / max) * 100))}%`
        list.append(h('li', {}, h('span', { class: 'zr-name' }, x.folder ? `${x.name}/` : x.name), bar, h('span', { class: 'zr-size' }, x.folder ? `${t('{n} files', { n: x.files })} · ${fmtSize(x.bytes)}` : fmtSize(x.bytes))))
      }
      zipReport.append(list)
    }
    void file
  }

  async function setFile(file: File | null | undefined) {
    state.file = file ?? null
    inspected = null
    const seq = ++inspectSeq
    fname.textContent = state.file ? `${state.file.name} (${fmtSize(state.file.size)})` : ''
    drop.classList.toggle('has', !!state.file)
    if (!state.file) {
      zipReport.hidden = true
      zipReport.replaceChildren()
      return
    }
    zipReport.hidden = false
    zipReport.replaceChildren(h('p', { class: 'zr-line' }, t('Checking the zip…')))
    const f = state.file
    const entries = await zipEntries(f)
    if (seq !== inspectSeq) return
    inspected = inspectZip(entries, f)
    renderReport(f, inspected, entries !== null)
  }

  function setBusy(b: boolean) {
    state.busy = b
    btnSave.disabled = b
    btnCancel.disabled = b
    btnBack.disabled = b
  }

  function code(t: string) {
    return h('code', {}, t)
  }

  function openEdit(id: string | null) {
    const row = id != null ? findRow(id) : undefined
    if (row && !canWrite(row)) return
    state.editId = row ? row.id : null
    svTitle.textContent = row ? t('Edit: {name}', { name: valOf(row, 'name') }) : t('New site')
    inName.value = row ? valOf(row, 'name') : ''
    inDesc.value = row ? valOf(row, 'description') : ''
    inZip.value = ''
    inThumb.value = ''
    void setFile(null)
    // a site by address (older version) keeps only its name, description and thumbnail here
    const legacy = !!row && isWeb(row)
    zipRow.hidden = legacy
    legacyRow.hidden = !legacy
    legacyAddr.textContent = row ? valOf(row, 'url') : ''
    state.thumb = undefined
    showThumb(row ? thumbOf(row) : '')
    state.logo = undefined
    inLogo.value = ''
    showLogo(row ? valOf(row, 'logo') : '')
    state.logoBg = undefined
    showLogoBg(row ? logoBgOf(row) : '')
    const current = !!row && hasSite(row) && !legacy
    zipReq.hidden = current
    if (current) {
      zipHint.replaceChildren(
        t('Leave empty to keep the current site ('),
        code(valOf(row, 'zip_name') || valOf(row, 'entry')),
        t(', {n} files). A new zip replaces all the files of the site.', { n: valOf(row, 'files') || '?' }),
      )
    } else {
      zipHint.replaceChildren(
        t('The zip must contain an '),
        code('index.html'),
        t(', also inside a folder: the least nested one is used. Use relative links ('),
        code('css/style.css'),
        t(', not '),
        code('/css/style.css'),
        ').',
      )
    }
    msg('', 'form')
    setBusy(false)
    showView('edit')
    const d = dialog({
      title: svTitle.textContent ?? '',
      body: siteForm,
      actions: [btnCancel, btnSave],
      onClose: () => {
        if (editDialog === d) editDialog = null
        if (state.view === 'edit') showView('list')
      },
    })
    d.el.classList.add('msks-modal')
    // Escape does not close it while an upload runs
    d.el.addEventListener('cancel', (ev) => {
      if (state.busy) ev.preventDefault()
    })
    editDialog = d
    inName.focus()
  }

  /** A site made by address (older version): in a new tab, as the click is the gesture that allows it. */
  function openWeb(row: Row) {
    window.open(valOf(row, 'url'), '_blank', 'noopener,noreferrer')
  }

  async function openShow(id: string, hash = '') {
    const row = findRow(id)
    if (!row) return
    if (!hasSite(row)) {
      msg(canWrite(row) ? t('this site has no files: use Edit to upload the zip') : t('this site has no files'), 'list', true)
      return
    }
    msg('')
    if (isWeb(row)) return openWeb(row)
    try {
      // temporary URL on the origin of the contents: the iframe has no credentials
      const url = await msk.content.url(id)
      state.editId = id
      svTitle.textContent = valOf(row, 'name')
      showView('show')
      state.siteUrl = url
      sframe.src = withContext(url, hash)
      writeOpen({ id, hash })
      } catch (e) {
      msg(t('could not open the site: {error}', { error: errText(e) }), 'list', true)
    }
  }

  function backToList() {
    if (state.busy) return
    showView('list')
  }
  const cancelEdit = () => {
    if (!state.busy) editDialog?.close()
  }

  // ---------- actions ----------

  function infoValues(file: File, info: SiteInfo) {
    return { zip_name: file.name, entry: info.entry || '', files: Number(info.files) || 0, size: Number(info.size) || 0 }
  }

  async function save() {
    if (state.busy) return
    msg('', 'form')
    const name = inName.value.trim()
    const description = inDesc.value
    const file = state.file
    const row = state.editId != null ? findRow(state.editId) : undefined
    const legacy = !!row && isWeb(row)
    if (!name) return msg(t('the name is required'), 'form', true)
    if (!legacy) {
      if (!file && !(row && hasSite(row))) return msg(t('choose the zip with the site'), 'form', true)
      if (file && !/\.zip$/i.test(file.name)) return msg(t('the file must be a .zip'), 'form', true)
      if (file && inspected?.problems.length) return msg(problemText(inspected.problems[0]!), 'form', true)
    }

    setBusy(true)
    try {
      if (legacy) {
        // a site by address: only the texts and the thumbnail change; the address and its sharing stay as they are
        const pic: Record<string, string> = {
          ...(state.thumb === undefined ? {} : { thumbnail: state.thumb ?? '' }),
          ...(state.logo === undefined ? {} : { logo: state.logo ?? '' }),
          ...(state.logoBg === undefined ? {} : { logo_bg: state.logoBg ?? '' }),
        }
        await crud.update(row!.id, { name, description, ...pic })
        setBusy(false)
        showView('list')
        msg(t('site updated'))
        await load()
        return
      }
      // Check of the names in the zip beforehand: an upload without an
      // index.html would replace the files of an existing site.
      if (file) {
        const names = await zipEntryNames(file)
        if (names && !hasIndexHtml(names)) throw new Error(NO_INDEX)
        msg(t('uploading and extracting {name}…', { name: file.name }), 'form')
      } else msg(t('saving…'), 'form')
      const pic: Record<string, string> = {
          ...(state.thumb === undefined ? {} : { thumbnail: state.thumb ?? '' }),
          ...(state.logo === undefined ? {} : { logo: state.logo ?? '' }),
          ...(state.logoBg === undefined ? {} : { logo_bg: state.logoBg ?? '' }),
        }

      if (!row) {
        // new: first the row, then the content; if the content fails,
        // the row just created is deleted (no empty sites)
        const created = await crud.create({ name, description, ...pic })
        try {
          const info = await msk.content.upload(created.id, file!)
          if (!info.entry) throw new Error(NO_INDEX)
          await crud.update(created.id, infoValues(file!, info))
        } catch (e) {
          await crud.remove(created.id).catch(() => {})
          throw e
        }
      } else if (file) {
        // same id: the new zip replaces the whole content
        const info = await msk.content.upload(row.id, file)
        await crud.update(row.id, { name, description, ...pic, ...infoValues(file, info) })
        if (!info.entry) {
          await load()
          throw new Error(NO_INDEX + ': ' + t('upload the site again with a valid zip'))
        }
      } else {
        await crud.update(row.id, { name, description, ...pic })
      }
      setBusy(false)
      showView('list')
      msg(row ? t('site updated') : t('site created'))
      await load()
    } catch (e) {
      setBusy(false)
      msg(errText(e), 'form', true)
    }
  }

  async function share(id: string) {
    msg('')
    try {
      await msk.share(id)
    } catch (e) {
      msg(errText(e), 'list', true)
    }
    await load()
  }

  async function del(id: string) {
    const row = findRow(id)
    if (!row) return
    if (!(await msk.confirm(t('Delete the site "{name}" and all its files?', { name: valOf(row, 'name') })))) return
    msg('')
    try {
      // the server deletes the content too
      await crud.remove(id)
      msg(t('site deleted'))
      await load()
    } catch (e) {
      msg(errText(e), 'list', true)
    }
  }

  // ---------- events ----------

  filter.addEventListener('input', () => {
    state.filter = filter.value
    renderRows()
  })
  btnNew.addEventListener('click', () => openEdit(null))
  btnBack.addEventListener('click', backToList)
  btnCancel.addEventListener('click', cancelEdit)
  btnSave.addEventListener('click', () => void save())
  inName.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void save()
  })
  inZip.addEventListener('change', () => void setFile(inZip.files?.[0]))
  btnMove.addEventListener('click', () => {
    const rows = bookmarkRows(state.rows)
    if (!rows.length) return
    downloadCsv('sites-for-bookmarks.csv', rows, { header: BOOKMARKS_HEADER })
    msg(t('Downloaded {n} sites for Bookmarks. In Bookmarks press Import and choose the file.', { n: rows.length }))
  })
  inThumb.addEventListener('change', () => {
    const f = inThumb.files?.[0]
    if (!f) return
    toThumbnail(f).then(
      (d) => {
        state.thumb = d
        showThumb(d)
        msg('', 'form')
      },
      () => {
        inThumb.value = ''
        msg(t('the thumbnail must be an image (png, jpeg, webp or gif)'), 'form', true)
      },
    )
  })
  inLogo.addEventListener('change', () => {
    const f = inLogo.files?.[0]
    if (!f) return
    toLogo(f).then(
      (d) => {
        state.logo = d
        showLogo(d)
        msg('', 'form')
      },
      () => {
        inLogo.value = ''
        msg(t('the logo must be an image (png, jpeg, webp or gif)'), 'form', true)
      },
    )
  })
  inLogoBg.addEventListener('input', () => {
    state.logoBg = inLogoBg.value
    showLogoBg(inLogoBg.value)
  })
  btnLogoBgClear.addEventListener('click', () => {
    state.logoBg = null
    showLogoBg('')
  })
  btnLogoClear.addEventListener('click', () => {
    state.logo = null
    inLogo.value = ''
    showLogo('')
  })
  btnThumbClear.addEventListener('click', () => {
    state.thumb = null
    inThumb.value = ''
    showThumb('')
  })
  const setLayout = (l: 'cards' | 'table') => {
    state.layout = l
    try {
      localStorage.setItem(VIEW_KEY, l)
    } catch {
      /* not kept */
    }
    renderRows()
  }
  btnCards.addEventListener('click', () => setLayout('cards'))
  btnTable.addEventListener('click', () => setLayout('table'))

  drop.addEventListener('dragover', (ev) => {
    ev.preventDefault()
    drop.classList.add('over')
    sub_.textContent = t('Drop the zip here')
  })
  drop.addEventListener('dragleave', () => {
    drop.classList.remove('over')
    sub_.textContent = t('drag the zip here or click to choose it')
  })
  drop.addEventListener('drop', (ev) => {
    ev.preventDefault()
    drop.classList.remove('over')
    sub_.textContent = t('drag the zip here or click to choose it')
    const f = ev.dataTransfer?.files?.[0]
    if (f) void setFile(f)
  })

  // ---------- start ----------

  showView('list')
  // «Open» of the Home: the page opens at `view/<id>`, with that site shown
  const wanted = /^view\/(.+)$/.exec(msk.at ?? '')?.[1]
  void msk.loading(load()).then(() => {
    if (wanted) void openShow(wanted)
    else if (restore) void openShow(restore.id, restore.hash)
  })
}
