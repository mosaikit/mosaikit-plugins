// File manager: navigation by id, multiple selection, actions according to the level of permission.
import { emptyState, pageHead, shortcuts, virtualList, type FileEntry, type FolderSuggestion, type Listing, type Msk, type Shortcuts, type VirtualList } from '@mosaikit/plugin-api'
import { choiceDialog, closeDialog, dialogOpen, nameList, pickFolder, promptDialog } from './dialogs.ts'
import { fileIcon, h, saveBlob, spinner, svg, type IconName } from './dom.ts'
import { getLang, locale, t } from './i18n.ts'
import { closeViewer, loadPreview, openViewer, viewerOpen, type Preview } from './preview.ts'
import { columnsFor, newest, parseFavs, refreshFavs, sharedWithMe as othersFiles, toggleFavs, walk, type Fav, type Place } from './places.ts'
import {
  THUMB_MAX,
  atLeast,
  errMsg,
  fmtDate,
  fmtSize,
  freeName,
  growFor,
  kindLabel,
  kindOf,
  levelLabel,
  PAGE,
  plural,
  previewable,
  previewMode,
  sortEntries,
  type SortKey,
} from './util.ts'

const PREF_KEY = 'msk_files_prefs'
const DRAG_TYPE = 'application/x-mosaikit-files'

type View = 'list' | 'grid'

/** From this many items a folder is drawn by a virtual list (only the rows in sight), not a page at a time. */
const VIRTUAL_FROM = 400
const FAV_KEY = 'msk_files_favs'

/** From this size a file goes up in pieces (one request is limited), and a zip is not unpacked (it is read in memory). */
const BIG_FILE = 100 << 20
const UNPACK_MAX = 400 << 20

/** A file of a folder that is being uploaded, with the folders on its way from the top one (`file` absent: an empty folder). */
interface TreeItem {
  dir: string[]
  file?: File
}

/** The files of a folder picked in the dialog of the browser, by their `webkitRelativePath`. */
function treeOfFiles(files: File[]): TreeItem[] {
  const out: TreeItem[] = []
  for (const f of files) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    const segs = rel.split('/').filter(Boolean)
    if (segs.length < 2) continue
    out.push({ dir: segs.slice(0, -1), file: f })
  }
  return out
}

const entries = (d: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> =>
  new Promise((resolve, reject) => {
    const reader = d.createReader()
    const all: FileSystemEntry[] = []
    // the reader gives a part at a time (a hundred or so) until it gives none
    const next = () =>
      reader.readEntries((part) => {
        if (!part.length) resolve(all)
        else {
          all.push(...part)
          next()
        }
      }, reject)
    next()
  })

/** Walks a folder dropped from the desktop: every file with its path, every empty folder too. */
async function walkEntry(e: FileSystemEntry, dir: string[], out: TreeItem[]): Promise<void> {
  if (e.isFile) {
    const f = await new Promise<File>((resolve, reject) => (e as FileSystemFileEntry).file(resolve, reject))
    out.push({ dir, file: f })
    return
  }
  const here = [...dir, e.name]
  const kids = await entries(e as FileSystemDirectoryEntry)
  if (!kids.length) out.push({ dir: here })
  for (const k of kids) await walkEntry(k, here, out)
}
type ActId =
  | 'open'
  | 'tab'
  | 'download'
  | 'rename'
  | 'move'
  | 'copy'
  | 'duplicate'
  | 'share'
  | 'delete'
  | 'mkdir'
  | 'upload'
  | 'uploaddir'
  | 'profiles'
  | 'profilescwd'
  | 'selall'
  | 'refresh'
  | 'zipcwd'
  | 'sharecwd'
  | 'clear'
  | 'fav'
  | 'reveal'

interface Action {
  id: ActId
  label: string
  icon: IconName
  danger?: boolean
  primary?: boolean
  kbd?: string
}

interface Prefs {
  view: View
  sortKey: SortKey
  sortDir: 1 | -1
}

function loadPrefs(): Prefs {
  const def: Prefs = { view: 'list', sortKey: 'name', sortDir: 1 }
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') as Partial<Prefs>
    return {
      view: p.view === 'grid' ? 'grid' : 'list',
      sortKey: (['name', 'kind', 'modified', 'size'] as const).includes(p.sortKey as SortKey) ? (p.sortKey as SortKey) : def.sortKey,
      sortDir: p.sortDir === -1 ? -1 : 1,
    }
  } catch {
    return def
  }
}

function initialFolder(): string | null {
  try {
    const m = /^#f=([0-9a-fA-F-]{36})$/.exec(location.hash)
    return m ? m[1] : null
  } catch {
    return null
  }
}

/** Where another plugin asked to open Files (`msk.files.open`): `f=<folder id>`, and `&share=1` to open the sharing dialog of that folder. */
export function parsePlace(at: string | undefined): { folder: string; share: boolean } | null {
  const m = /^f=([0-9a-fA-F-]{36})(&share=1)?$/.exec(at ?? '')
  return m ? { folder: m[1], share: !!m[2] } : null
}

export class FileManager {
  private parent: string | null = initialFolder()
  private listing: Listing | null = null
  private entries: FileEntry[] = []
  private sel = new Set<string>()
  private anchor: string | null = null
  private filter = ''
  private prefs = loadPrefs()
  private loading = false
  private loadError = ''
  private loadSeq = 0
  /** the page was opened to share this folder: the dialog opens once the folder is listed and the person manages it */
  private shareOnOpen = false
  /** where the list comes from: the folders, or one of the virtual folders (Recent, Favourites, Shared with me) */
  private place: Place = 'files'
  private favs: Fav[] = []
  /** «Show in folder» from a virtual folder: select this item once the folder is listed */
  private revealId: string | null = null
  /** a note about the walk of Recent when it stopped before the end */
  private placeNote = ''
  private vl: VirtualList | null = null
  private vcols = 1
  private keys: Shortcuts | null = null
  /** the sort of the folders while Recent (by date) is shown */
  private savedSort: { key: SortKey; dir: 1 | -1 } | null = null

  private detail: { key: string; preview?: Preview; error?: string } | null = null
  private sideKey = ''
  /** how many of the sorted items are drawn (a page at a time); starts again when the folder, filter, sort or view changes */
  private shown = PAGE
  private pageKey = ''
  private pager: IntersectionObserver | null = null
  private thumbs = new Map<string, string>()
  private thumbQueue: FileEntry[] = []
  private thumbBusy = 0
  private dragIds: string[] | null = null
  private menu: HTMLElement | null = null
  private osDragDepth = 0

  private readonly root: HTMLElement
  private readonly search: HTMLInputElement
  private readonly viewSeg: HTMLElement
  private readonly headActs: HTMLElement
  private readonly headMore: HTMLElement
  private readonly crumbs: HTMLElement
  private readonly places: HTMLElement
  private readonly bar: HTMLElement
  private readonly main: HTMLElement
  private readonly side: HTMLElement
  private readonly status: HTMLElement
  private readonly picker: HTMLInputElement
  /** the input of the folder picker, made when it is asked for (a second input of type file would be in the way of the pages and tests that look for the one of the files) */
  private dirPicker: HTMLInputElement | null = null
  private readonly progress: HTMLElement

  constructor(
    private readonly el: HTMLElement,
    private readonly msk: Msk,
  ) {
    const place = parsePlace(this.msk.at)
    if (place) {
      this.parent = place.folder
      this.shareOnOpen = place.share
    }
    this.search = h('input', { type: 'search', placeholder: t('Search in this folder'), 'aria-label': t('Search in this folder') })
    this.search.addEventListener('input', () => {
      this.filter = this.search.value
      this.render()
    })
    this.search.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        this.search.value = ''
        this.filter = ''
        this.render()
        this.root.focus()
      }
      ev.stopPropagation()
    })
    this.viewSeg = h('div', { class: 'fm-seg', role: 'group', 'aria-label': t('View') })
    this.headActs = h('div', { class: 'fm-headacts' })
    this.headMore = h('div', { class: 'fm-headacts' })
    this.crumbs = h('nav', { class: 'fm-crumbs', 'aria-label': t('Path') })
    this.places = h('nav', { class: 'fm-places', 'aria-label': t('Places') })
    this.favs = parseFavs(this.readFavs())
    this.bar = h('div', { class: 'fm-bar' })
    this.main = h('div', { class: 'fm-main' })
    this.side = h('aside', { class: 'fm-side', 'aria-label': t('Details') })
    this.status = h('div', { class: 'fm-status' })
    this.progress = h('div', { class: 'fm-progress', 'aria-live': 'polite' })
    this.picker = h('input', { type: 'file', multiple: true, hidden: true })
    this.picker.addEventListener('change', () => {
      const files = [...(this.picker.files ?? [])]
      this.picker.value = ''
      void this.upload(files, this.parent, this.entries)
    })
    this.root = h(
      'div',
      { class: 'fm', tabindex: -1 },
      // the header and the search never scroll (the same header as the pages of Mosaikit); the files do
      pageHead({
        title: t('Documents'),
        sub: msk.user ? msk.user.name || msk.user.username : undefined,
        actions: [this.headActs],
        filters: [this.viewSeg, this.headMore, h('label', { class: 'fm-search' }, svg('search'), this.search)],
      }),
      h('div', { class: 'fm-content' }, this.places, this.crumbs, this.bar, h('div', { class: 'fm-body' }, this.main, this.side), this.status),
      this.picker,
    )
    el.replaceChildren(this.root)
    document.body.append(this.progress)
    this.bindMain()
    document.addEventListener('keydown', this.onKey)
    this.registerShortcuts()
    document.addEventListener('mousedown', this.onDocDown)
    window.addEventListener('blur', this.closeMenu)
    void this.msk.loading(this.refresh())
    this.root.focus()
  }

  dispose() {
    this.keys?.dispose()
    this.vl?.destroy()
    document.removeEventListener('keydown', this.onKey)
    document.removeEventListener('mousedown', this.onDocDown)
    window.removeEventListener('blur', this.closeMenu)
    closeViewer()
    closeDialog()
    this.closeMenu()
    this.setDetail(null)
    this.clearThumbs()
    this.progress.remove()
    this.dirPicker?.remove()
    this.el.replaceChildren()
  }

  // ------------------------------------------------------------------ data

  private get me(): string | undefined {
    return this.msk.user?.id
  }

  private get canCreate(): boolean {
    if (this.place !== 'files') return false
    // a visitor who is not signed in only has `use`: nothing to create
    if (!this.msk.can('create')) return false
    return atLeast(this.listing?.my_level ?? (this.parent === null ? 'write' : undefined), 'write')
  }

  // ----------------------------------------------------------- favourites, places, shortcuts

  /** Favourites live in the browser of the person (one list per person): the server has no flag for them. */
  private readFavs(): string | null {
    try {
      return localStorage.getItem(`${FAV_KEY}_${this.me ?? ''}`)
    } catch {
      return null
    }
  }

  private saveFavs() {
    try {
      localStorage.setItem(`${FAV_KEY}_${this.me ?? ''}`, JSON.stringify(this.favs))
    } catch {
      // storage not available: the favourites last until the page closes
    }
  }

  private isFav(id: string): boolean {
    return this.favs.some((f) => f.id === id)
  }

  private toggleFav(items: FileEntry[]) {
    if (!items.length) return
    const r = toggleFavs(this.favs, items)
    this.favs = r.favs
    this.saveFavs()
    this.msk.toast(r.added ? t('Added to favourites') : t('Removed from favourites'))
    if (this.place === 'favourites') void this.refresh()
    else this.render()
  }

  private placeTitle(p: Place): string {
    return p === 'recent' ? t('Recent') : p === 'favourites' ? t('Favourites') : p === 'shared' ? t('Shared with me') : t('My files')
  }

  openPlace(p: Place) {
    if (p === 'files') return this.go(null)
    if (p === this.place) return this.act('refresh')
    this.place = p
    if (p === 'recent' && !this.savedSort) {
      this.savedSort = { key: this.prefs.sortKey, dir: this.prefs.sortDir }
      this.prefs.sortKey = 'modified'
      this.prefs.sortDir = -1
    } else if (p !== 'recent') this.restoreSort()
    this.parent = null
    this.listing = null
    this.entries = []
    this.filter = ''
    this.search.value = ''
    this.sel.clear()
    this.anchor = null
    this.clearThumbs()
    this.setDetail(null)
    try {
      history.replaceState(null, '', location.pathname + location.search)
    } catch {
      // history not available
    }
    void this.refresh(false)
  }

  private renderPlaces() {
    const icon: Record<Place, IconName> = { files: 'home', recent: 'clock', favourites: 'star', shared: 'users' }
    this.places.replaceChildren(
      ...(['files', 'recent', 'favourites', 'shared'] as Place[]).map((p) => {
        const cur = this.place === p
        const b = h(
          'button',
          { type: 'button', class: 'fm-place' + (cur ? ' cur' : ''), 'aria-current': cur ? 'page' : null, 'data-place': p },
          svg(icon[p]),
          h('span', null, this.placeTitle(p)),
          p === 'favourites' && this.favs.length ? h('small', null, String(this.favs.length)) : null,
        )
        b.onclick = () => this.openPlace(p)
        return b
      }),
    )
  }

  private registerShortcuts() {
    const free = () => !viewerOpen() && !dialogOpen() && !this.menu
    const g = t('Go to')
    const sel = t('Selection')
    const key = (keys: string, label: string, run: () => void, extra: Partial<Parameters<typeof shortcuts>[0][number]> = {}) => ({ keys, label, run, when: free, ...extra })
    // the keys handled by the page itself (below, onKey) are listed for the help sheet only
    const known = (keys: string, label: string, group: string) => ({ keys, label, group, run: () => {}, when: () => false })
    this.keys = shortcuts(
      [
        key('/', t('Search in this folder'), () => this.search.focus()),
        key('u', t('Upload files'), () => this.act('upload'), { when: () => free() && this.canCreate }),
        key('n', t('New folder'), () => this.act('mkdir'), { when: () => free() && this.canCreate }),
        key('r', t('Refresh'), () => this.act('refresh')),
        key('v', t('Switch between list and grid'), () => {
          this.prefs.view = this.prefs.view === 'grid' ? 'list' : 'grid'
          this.savePrefs()
          this.render()
        }),
        key('f', t('Add to favourites'), () => this.toggleFav(this.selected()), { group: sel, when: () => free() && this.selected().length > 0 }),
        key('g m', t('My files'), () => this.openPlace('files'), { group: g }),
        key('g r', t('Recent'), () => this.openPlace('recent'), { group: g }),
        key('g f', t('Favourites'), () => this.openPlace('favourites'), { group: g }),
        key('g s', t('Shared with me'), () => this.openPlace('shared'), { group: g }),
        known('arrowdown', t('Move the selection (also ↑ ← →)'), sel),
        known('shift+arrowdown', t('Extend the selection'), sel),
        known('ctrl+a', t('Select all'), sel),
        known('escape', t('Clear the selection'), sel),
        known('enter', t('Open'), sel),
        known('space', t('Preview'), sel),
        known('f2', t('Rename'), sel),
        known('delete', t('Delete'), sel),
        known('backspace', t('Parent folder'), g),
      ],
      { labels: { title: t('Keyboard shortcuts'), close: t('Close'), general: t('Files'), then: t('then') } },
    )
  }

  private byId(id: string): FileEntry | undefined {
    return this.entries.find((e) => e.id === id)
  }

  private sorted(): FileEntry[] {
    return sortEntries(this.entries, this.prefs.sortKey, this.prefs.sortDir, this.filter)
  }

  private selected(): FileEntry[] {
    return this.sorted().filter((e) => this.sel.has(e.id))
  }

  private savePrefs() {
    try {
      // the date order of Recent is not the order of the folders: it is not kept
      const keep = this.savedSort ? { ...this.prefs, sortKey: this.savedSort.key, sortDir: this.savedSort.dir } : this.prefs
      localStorage.setItem(PREF_KEY, JSON.stringify(keep))
    } catch {
      // storage not available
    }
  }

  private folderName(): string {
    if (this.place !== 'files') return this.placeTitle(this.place)
    const p = this.listing?.path
    return p && p.length ? p[p.length - 1].name : t('My files')
  }

  private sharedWithMe(e: FileEntry): boolean {
    return this.parent === null && !!this.me && e.owner_id !== this.me
  }

  /** The virtual folders: what the list shows is gathered from the folders (Recent), the listing of the top (Shared with me) or the saved favourites checked against their folders. */
  private async refreshPlace(my: number, keepSel: boolean): Promise<void> {
    const place = this.place
    this.loading = true
    this.placeNote = ''
    if (!this.listing) this.render()
    const list = (p: string | null) => this.msk.files.list(p)
    let entries: FileEntry[] = []
    try {
      if (place === 'shared') entries = othersFiles((await list(null)).entries, this.me)
      else if (place === 'favourites') {
        // the saved entries show at once; the folders then tell what changed or is gone
        entries = this.favs.slice() as FileEntry[]
        this.listing = { parent: null, path: [], entries, my_level: 'read' }
        this.entries = entries
        this.loading = false
        this.render()
        const fresh = await refreshFavs(this.favs, list)
        if (my !== this.loadSeq) return
        this.favs = fresh
        this.saveFavs()
        entries = fresh as FileEntry[]
      } else {
        const w = await walk(list, { maxFolders: 40 })
        entries = newest(w.entries, 60)
        if (!w.complete) this.placeNote = t('Looked in the first {n} folders', { n: w.folders })
      }
      this.loadError = ''
    } catch (e) {
      if (my !== this.loadSeq) return
      this.loadError = errMsg(e)
      entries = []
    }
    if (my !== this.loadSeq) return
    this.listing = { parent: null, path: [], entries, my_level: 'read' }
    this.entries = entries
    const ids = new Set(entries.map((e) => e.id))
    this.sel = keepSel ? new Set([...this.sel].filter((id) => ids.has(id))) : new Set()
    if (this.anchor && !ids.has(this.anchor)) this.anchor = null
    this.loading = false
    this.sideKey = ''
    this.render()
  }

  async refresh(keepSel = true): Promise<void> {
    const my = ++this.loadSeq
    if (this.place !== 'files') return this.refreshPlace(my, keepSel)
    const parent = this.parent
    this.loading = true
    if (!this.listing) this.render()
    try {
      const l = await this.msk.files.list(parent)
      if (my !== this.loadSeq) return
      this.listing = l
      this.entries = l.entries
      this.loadError = ''
      if (this.shareOnOpen) {
        this.shareOnOpen = false
        if (parent && atLeast(l.my_level, 'manage')) setTimeout(() => void this.share(parent), 0)
      }
      const ids = new Set(l.entries.map((e) => e.id))
      this.sel = keepSel ? new Set([...this.sel].filter((id) => ids.has(id))) : new Set()
      if (this.revealId && ids.has(this.revealId)) {
        this.sel = new Set([this.revealId])
        this.anchor = this.revealId
      }
      this.revealId = null
      if (this.anchor && !ids.has(this.anchor)) this.anchor = null
    } catch (e) {
      if (my !== this.loadSeq) return
      if (parent !== null) {
        this.msk.toast(t('Folder not available: {error}', { error: errMsg(e) }), true)
        this.loading = false
        return this.go(null)
      }
      this.loadError = errMsg(e)
      this.entries = []
    }
    this.loading = false
    this.sideKey = '' // details to draw again (names, levels)
    this.render()
  }

  private restoreSort() {
    if (!this.savedSort) return
    this.prefs.sortKey = this.savedSort.key
    this.prefs.sortDir = this.savedSort.dir
    this.savedSort = null
  }

  go(id: string | null) {
    this.place = 'files'
    this.restoreSort()
    this.parent = id
    this.listing = null
    this.entries = []
    this.filter = ''
    this.search.value = ''
    this.sel.clear()
    this.anchor = null
    this.clearThumbs()
    try {
      history.replaceState(null, '', id ? '#f=' + id : location.pathname + location.search)
    } catch {
      // history not available
    }
    void this.refresh(false)
  }

  private goUp() {
    const p = this.listing?.path ?? []
    if (this.parent === null) return
    this.go(p.length >= 2 ? p[p.length - 2].id : null)
  }

  // -------------------------------------------------------------- actions

  private selectionActions(items: FileEntry[]): Action[] {
    const out: Action[] = []
    if (!items.length) return out
    const one = items.length === 1 ? items[0] : null
    const allManage = items.every((e) => atLeast(e.my_level, 'manage'))
    if (one && this.place !== 'files' && (one.parent_id !== null || this.place === 'recent' || this.place === 'favourites')) out.push({ id: 'reveal', label: t('Show in folder'), icon: 'open' })
    if (one) {
      if (one.is_dir) out.push({ id: 'open', label: t('Open'), icon: 'open', kbd: t('Enter'), primary: true })
      else if (previewable(one)) out.push({ id: 'open', label: t('Preview'), icon: 'eye', kbd: t('Enter'), primary: true })
      if (!one.is_dir) out.push({ id: 'tab', label: t('Open in tab'), icon: 'external' })
    }
    const anyDir = items.some((e) => e.is_dir)
    out.push({ id: 'download', label: one?.is_dir ? t('Download zip') : anyDir ? t('Download (zip for the folders)') : t('Download'), icon: one?.is_dir ? 'zip' : 'download' })
    if (one && atLeast(one.my_level, 'write')) out.push({ id: 'rename', label: t('Rename'), icon: 'edit', kbd: 'F2' })
    if (allManage) out.push({ id: 'move', label: t('Move to…'), icon: 'move' })
    out.push({ id: 'copy', label: t('Copy to…'), icon: 'copy' })
    if (this.canCreate) out.push({ id: 'duplicate', label: t('Duplicate here'), icon: 'copy' })
    if (one?.is_dir) out.push({ id: 'profiles', label: t('Use in another app…'), icon: 'open' })
    if (one && atLeast(one.my_level, 'manage')) out.push({ id: 'share', label: t('Share'), icon: 'share' })
    out.push({ id: 'fav', label: items.every((e) => this.isFav(e.id)) ? t('Remove from favourites') : t('Add to favourites'), icon: 'star', kbd: 'F' })
    if (allManage) out.push({ id: 'delete', label: t('Delete'), icon: 'trash', danger: true, kbd: t('Del') })
    return out
  }

  private folderActions(): Action[] {
    const out: Action[] = []
    if (this.canCreate) {
      out.push({ id: 'upload', label: t('Upload files'), icon: 'upload', primary: true })
      out.push({ id: 'uploaddir', label: t('Upload folder'), icon: 'upload' })
      out.push({ id: 'mkdir', label: t('New folder'), icon: 'folderPlus' })
    }
    if (this.entries.length) out.push({ id: 'selall', label: t('Select all'), icon: 'check', kbd: 'Ctrl+A' })
    out.push({ id: 'refresh', label: t('Refresh'), icon: 'refresh' })
    if (this.parent !== null) {
      out.push({ id: 'zipcwd', label: t('Download folder (.zip)'), icon: 'zip' })
      out.push({ id: 'profilescwd', label: t('Use in another app…'), icon: 'open' })
      if (atLeast(this.listing?.my_level, 'manage')) out.push({ id: 'sharecwd', label: t('Share folder'), icon: 'share' })
    }
    return out
  }

  private act(id: ActId) {
    this.closeMenu()
    const items = this.selected()
    const one = items.length === 1 ? items[0] : null
    switch (id) {
      case 'open':
        if (one) this.openItem(one)
        break
      case 'tab':
        if (one) this.openTab(one)
        break
      case 'download':
        void this.download(items)
        break
      case 'rename':
        if (one) this.rename(one)
        break
      case 'move':
        this.transferDialog(items, 'move')
        break
      case 'copy':
        this.transferDialog(items, 'copy')
        break
      case 'duplicate':
        void this.transfer(items, this.parent, 'copy', '')
        break
      case 'share':
        if (one) void this.share(one.id)
        break
      case 'delete':
        void this.remove(items)
        break
      case 'mkdir':
        this.mkdir()
        break
      case 'upload':
        this.picker.click()
        break
      case 'uploaddir':
        this.pickDirectory()
        break
      case 'profiles':
        if (one?.is_dir) void this.useElsewhere(one.id, one.name)
        break
      case 'profilescwd':
        if (this.parent) void this.useElsewhere(this.parent, this.folderName())
        break
      case 'selall':
        this.sorted().forEach((e) => this.sel.add(e.id))
        this.render()
        break
      case 'refresh':
        this.clearThumbs()
        this.setDetail(null)
        void this.refresh()
        break
      case 'zipcwd':
        if (this.parent) void this.downloadZip(this.parent, this.folderName())
        break
      case 'sharecwd':
        if (this.parent) void this.share(this.parent)
        break
      case 'clear':
        this.sel.clear()
        this.render()
        break
      case 'fav':
        this.toggleFav(items)
        break
      case 'reveal':
        if (one) {
          this.revealId = one.id
          this.go(one.parent_id)
        }
        break
    }
  }

  /** `iconOnly`: no text, the label is the accessible name and the tooltip (selection bar). */
  private button(a: Action, solid = false, iconOnly = false): HTMLButtonElement {
    const tip = a.kbd ? `${a.label} (${a.kbd})` : a.label
    const b = h(
      'button',
      {
        type: 'button',
        class: 'msk-btn mini' + (a.danger ? ' danger' : solid ? '' : ' ghost') + (iconOnly ? ' icon' : ''),
        title: iconOnly ? null : a.kbd ? tip : null,
        'aria-label': iconOnly ? a.label : null,
        'data-tip': iconOnly ? tip : null,
      },
      svg(a.icon),
      iconOnly ? '' : a.label,
    )
    b.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.act(a.id)
    })
    return b
  }

  private openItem(e: FileEntry) {
    if (e.is_dir) this.go(e.id)
    else if (previewable(e)) this.view(e)
    else void this.download([e])
  }

  private view(e: FileEntry) {
    const items = this.sorted().filter(previewable)
    openViewer({
      msk: this.msk,
      items,
      index: items.findIndex((x) => x.id === e.id),
      onShow: (cur) => {
        this.sel = new Set([cur.id])
        this.anchor = cur.id
        this.render()
      },
      onDownload: (cur) => void this.download([cur]),
      onOpenTab: (cur) => this.openTab(cur),
      onClose: () => this.root.focus(),
    })
  }

  /** New tab opened at once (gesture of the user), then sent to the temporary URL. */
  private openTab(e: FileEntry) {
    const w = window.open('', '_blank')
    if (!w) {
      this.msk.toast(t('The browser blocked the new tab'), true)
      return
    }
    try {
      w.opener = null
    } catch {
      // ignore
    }
    this.msk.files.url(e.id).then(
      (url) => {
        w.location.href = url
      },
      (err) => {
        w.close()
        this.msk.toast(errMsg(err), true)
      },
    )
  }

  private async share(id: string) {
    try {
      await this.msk.share(id)
      await this.refresh()
    } catch (e) {
      this.msk.toast(errMsg(e), true)
    }
  }

  private async seq<T extends { name: string }>(items: T[], fn: (it: T) => Promise<unknown>): Promise<string[]> {
    const errors: string[] = []
    for (const it of items) {
      try {
        await fn(it)
      } catch (e) {
        errors.push(`${it.name}: ${errMsg(e)}`)
      }
    }
    return errors
  }

  private report(errors: string[], okText?: string) {
    if (errors.length) this.msk.toast(errors.length === 1 ? errors[0] : t('{n} errors: {first}', { n: errors.length, first: errors[0] }), true)
    else if (okText) this.msk.toast(okText)
  }

  private async downloadZip(id: string, name: string) {
    this.msk.toast(t('Preparing the zip of “{name}”…', { name }))
    saveBlob(await this.msk.files.zip(id), name + '.zip')
  }

  private async download(items: FileEntry[]) {
    const errs = await this.seq(items, async (e) => {
      if (e.is_dir) return this.downloadZip(e.id, e.name)
      const url = await this.msk.files.url(e.id, true)
      // served as an attachment: the browser downloads without leaving the page
      const a = h('a', { href: url, style: 'display:none' })
      document.body.append(a)
      a.click()
      a.remove()
    })
    this.report(errs)
  }

  private mkdir() {
    if (!this.canCreate) return
    const parent = this.parent
    promptDialog({
      title: t('New folder'),
      icon: 'folderPlus',
      label: t('Name of the folder'),
      value: t('New folder'),
      ok: t('Create'),
      validate: (v) => (this.entries.some((e) => e.name === v) ? t('an item with this name already exists') : ''),
      run: async (name) => {
        const d = await this.msk.files.mkdir(name, parent)
        this.msk.toast(t('Folder “{name}” created', { name }))
        if (this.parent === parent) {
          this.sel = new Set([d.id])
          this.anchor = d.id
          await this.refresh()
        }
      },
    })
  }

  private rename(e: FileEntry) {
    promptDialog({
      title: t('Rename'),
      icon: 'edit',
      label: e.is_dir ? t('New name of the folder') : t('New name of the file'),
      value: e.name,
      ok: t('Rename'),
      selectBase: !e.is_dir,
      validate: (v) => (v !== e.name && this.entries.some((x) => x.name === v && x.parent_id === e.parent_id) ? t('an item with this name already exists') : ''),
      run: async (name) => {
        if (name === e.name) return
        await this.msk.files.rename(e.id, name)
        this.msk.toast(t('Renamed to “{name}”', { name }))
        await this.refresh()
      },
    })
  }

  private async remove(items: FileEntry[]) {
    items = items.filter((e) => atLeast(e.my_level, 'manage'))
    if (!items.length) return
    const dirs = items.some((e) => e.is_dir)
    const text =
      (items.length === 1 ? t('Delete “{name}”?', { name: items[0].name }) : t('Delete {n} items?', { n: items.length })) +
      (dirs ? ' ' + t('The folders will be deleted with all their content.') : '') +
      ' ' +
      t('They stay in the Trash for a while: you can restore them from there.')
    let ok = false
    try {
      ok = await this.msk.confirm(text)
    } catch (e) {
      this.msk.toast(errMsg(e), true)
    }
    if (!ok) return
    const errs = await this.seq(items, (e) => this.msk.files.remove(e.id))
    this.report(errs, items.length === 1 ? t('“{name}” deleted', { name: items[0].name }) : plural(items.length, 'item deleted', 'items deleted'))
    await this.refresh()
  }

  private transferDialog(items: FileEntry[], mode: 'move' | 'copy') {
    if (!items.length) return
    if (mode === 'move' && !items.every((e) => atLeast(e.my_level, 'manage'))) return
    const one = items.length === 1
    const title = mode === 'move' ? (one ? 'Move “{name}”' : 'Move {n} items') : one ? 'Copy “{name}”' : 'Copy {n} items'
    pickFolder(this.msk, {
      title: t(title, { name: items[0].name, n: items.length }),
      icon: mode === 'move' ? 'move' : 'copy',
      ok: mode === 'move' ? t('Move here') : t('Copy here'),
      start: this.parent,
      blocked: new Set(items.filter((e) => e.is_dir).map((e) => e.id)),
      source: this.parent,
      sameOk: mode === 'copy',
      run: (dest, name) => this.transfer(items, dest, mode, name),
      onCreated: (p) => {
        if (p === this.parent) void this.refresh()
      },
    })
  }

  private async transfer(items: FileEntry[], dest: string | null, mode: 'move' | 'copy', destName: string) {
    if (!items.length) return
    let landedPublic = false
    const errs = await this.seq(items, async (e) => {
      const r = await (mode === 'move' ? this.msk.files.move(e.id, dest) : this.msk.files.copy(e.id, dest))
      if ((r as { becomes_public?: boolean } | undefined)?.becomes_public) landedPublic = true
    })
    const DONE = {
      move: { one: ['“{name}” moved here', '“{name}” moved to “{dest}”'], many: ['{n} items moved here', '{n} items moved to “{dest}”'] },
      copy: { one: ['“{name}” copied here', '“{name}” copied to “{dest}”'], many: ['{n} items copied here', '{n} items copied to “{dest}”'] },
    }
    const done = DONE[mode][items.length === 1 ? 'one' : 'many'][dest === this.parent ? 0 : 1]
    this.report(errs, t(done, { name: items[0].name, n: items.length, dest: destName }))
    if (landedPublic) this.msk.toast(t('It is in a public folder: anyone can see it on the Home'), true)
    await this.refresh()
  }

  /** Uploads files (files only, not folders) into `dest`, asking what to do with the names already there. */
  async upload(files: File[], dest: string | null, known?: FileEntry[]) {
    if (!files.length) return
    let existing = known
    let destName = dest === this.parent ? this.folderName() : ''
    if (!existing) {
      try {
        const l = await this.msk.files.list(dest)
        existing = l.entries
        destName = l.path.length ? l.path[l.path.length - 1].name : t('My files')
        if (!atLeast(l.my_level, 'write')) {
          this.msk.toast(t('You do not have the permission to upload files to “{dest}”', { dest: destName }), true)
          return
        }
      } catch (e) {
        this.msk.toast(errMsg(e), true)
        return
      }
    }
    const byName = new Map(existing.map((e) => [e.name, e]))
    // zip archives: unpack them (into a folder of their own or here) or keep them as single files
    let list = files
    const zips = files.filter((f) => /\.zip$/i.test(f.name))
    if (zips.length) {
      const mode = await choiceDialog({
        title: zips.length === 1 ? t('“{name}” is a zip archive', { name: zips[0].name }) : t('{n} zip archives', { n: zips.length }),
        icon: 'zip',
        body: [
          t('Keep it as a single file, or unpack it keeping its folders?') +
            ' ' +
            t('A folder of files can be shared and used by address, for example by a map.'),
        ],
        choices: [
          { id: 'keep', label: t('Keep as a file') },
          { id: 'here', label: t('Unpack here') },
          { id: 'folder', label: t('Unpack into a new folder'), cls: '' },
        ],
      })
      if (!mode) return
      if (mode !== 'keep') {
        // a zip too big to unpack stays a file; its folder can be uploaded as a folder instead
        const big = zips.filter((z) => z.size > UNPACK_MAX)
        if (big.length) this.msk.toast(t('“{name}” is too big to unpack here: it is kept as a file (upload the folder instead)', { name: big[0].name }), true)
        list = files.filter((f) => !/\.zip$/i.test(f.name) || big.includes(f))
        await this.unpack(zips.filter((z) => !big.includes(z)), dest, mode === 'folder', new Set(byName.keys()), destName)
      }
    }
    if (!list.length) return
    const clash = list.filter((f) => byName.has(f.name))
    let choice: string | null = 'keep'
    if (clash.length) {
      choice = await choiceDialog({
        title: clash.length === 1 ? t('“{name}” already exists', { name: clash[0].name }) : t('{n} files already exist', { n: clash.length }),
        icon: 'info',
        body: [
          (clash.length === 1 ? t('The folder already has an item with this name.') : t('The folder already has items with these names.')) +
            ' ' +
            t('Do you want to replace them, keep both versions or skip them?'),
          nameList(clash.map((f) => ({ name: f.name, is_dir: !!byName.get(f.name)?.is_dir }))),
        ],
        choices: [
          { id: 'skip', label: t('Skip') },
          { id: 'keep', label: t('Keep both') },
          { id: 'replace', label: t('Replace'), cls: '' },
        ],
      })
      if (!choice) return
    }
    const taken = new Set(byName.keys())
    const jobs: { name: string; file: File; replace: boolean }[] = []
    for (const f of list) {
      const old = byName.get(f.name)
      let name = f.name
      let replace = false
      if (old || taken.has(name)) {
        if (choice === 'skip') continue
        // a folder with the same name is not replaced by a file
        if (choice === 'replace' && old && !old.is_dir && !jobs.some((j) => j.name === name)) replace = true
        else name = freeName(f.name, taken)
      }
      taken.add(name)
      jobs.push({ name, file: f, replace })
    }
    if (!jobs.length) return

    const label = h('span', { class: 'lbl' })
    const pct = h('span', { class: 'pct' })
    const fill = h('i')
    const box = h('div', { class: 'fm-up' }, h('div', { class: 'r' }, label, pct), h('div', { class: 'bar' }, fill))
    this.progress.append(box)
    const total = jobs.reduce((s, j) => s + j.file.size, 0) || 1
    let done = 0
    let i = 0
    const uploaded: string[] = []
    let landedPublic = false
    const errs = await this.seq(jobs, async (j) => {
      i++
      label.textContent = (jobs.length > 1 ? `${i}/${jobs.length} · ` : '') + j.name
      try {
        const e =
          j.file.size > BIG_FILE
            ? await this.msk.files.uploadLarge(j.file, j.name, {
                parent: dest,
                replace: j.replace,
                onProgress: (sent) => {
                  const p = Math.min(100, Math.round(((done + sent) / total) * 100))
                  fill.style.width = p + '%'
                  pct.textContent = p + '%'
                },
              })
            : await this.msk.files.upload(j.file, j.name, dest, j.replace)
        uploaded.push(e.id)
        if ((e as { becomes_public?: boolean }).becomes_public) landedPublic = true
      } finally {
        done += j.file.size
        const p = Math.round((done / total) * 100)
        fill.style.width = p + '%'
        pct.textContent = p + '%'
      }
    })
    setTimeout(() => box.remove(), 600)
    const here = dest === this.parent
    const up = jobs.length === 1 ? (here ? '“{name}” uploaded' : '“{name}” uploaded to “{dest}”') : here ? '{n} files uploaded' : '{n} files uploaded to “{dest}”'
    this.report(errs, t(up, { name: jobs[0].name, n: jobs.length, dest: destName }))
    if (landedPublic) this.msk.toast(t('It is in a public folder: anyone can see it on the Home'), true)
    if (dest === this.parent) {
      this.sel = new Set(uploaded)
      await this.refresh()
    } else {
      await this.refresh()
    }
  }

  /**
   * Uploads folders with what is in them into `dest`. Every top folder is a new one (a name already taken gets
   * another, like a copy), so nothing is merged and no name clashes inside; empty folders are made too.
   * Then the apps that recognise a folder are offered, like after unpacking a zip.
   */
  private async uploadTree(items: TreeItem[], dest: string | null) {
    if (!items.length) return
    let taken: Set<string>
    let destName = dest === this.parent ? this.folderName() : ''
    try {
      const l = await this.msk.files.list(dest)
      taken = new Set(l.entries.map((e) => e.name))
      if (!destName) destName = l.path.length ? l.path[l.path.length - 1].name : t('My files')
      if (!atLeast(l.my_level, 'write')) {
        this.msk.toast(t('You do not have the permission to upload files to “{dest}”', { dest: destName }), true)
        return
      }
    } catch (e) {
      this.msk.toast(errMsg(e), true)
      return
    }
    const label = h('span', { class: 'lbl' })
    const pct = h('span', { class: 'pct' })
    const fill = h('i')
    const box = h('div', { class: 'fm-up' }, h('div', { class: 'r' }, label, pct), h('div', { class: 'bar' }, fill))
    this.progress.append(box)
    const total = items.reduce((n, i) => n + (i.file?.size ?? 0), 0) || 1
    let done = 0
    let count = 0
    const ids = new Map<string, string>()
    const tops: { name: string; id: string }[] = []
    const errs: string[] = []
    const folder = async (segs: string[]): Promise<string> => {
      const key = segs.join('/')
      const known = ids.get(key)
      if (known) return known
      let name = segs[segs.length - 1]
      let parent = dest
      if (segs.length === 1) {
        if (taken.has(name)) name = freeName(name, taken, true)
        taken.add(name)
      } else {
        parent = await folder(segs.slice(0, -1))
      }
      const e = await this.msk.files.mkdir(name, parent)
      ids.set(key, e.id)
      if (segs.length === 1) tops.push({ name, id: e.id })
      return e.id
    }
    for (const it of items) {
      try {
        const dirId = await folder(it.dir)
        if (!it.file) continue
        label.textContent = it.file.name
        if (it.file.size > BIG_FILE) await this.msk.files.uploadLarge(it.file, it.file.name, { parent: dirId })
        else await this.msk.files.upload(it.file, it.file.name, dirId, false)
        count++
        done += it.file.size
        const p = Math.min(100, Math.round((done / total) * 100))
        fill.style.width = p + '%'
        pct.textContent = p + '%'
      } catch (e) {
        errs.push(`${it.dir.join('/')}/${it.file?.name ?? ''}: ${errMsg(e)}`)
      }
    }
    setTimeout(() => box.remove(), 600)
    this.report(
      errs,
      tops.length === 1
        ? t('“{name}” uploaded with {n} files', { name: tops[0].name, n: count })
        : t('{k} folders uploaded with {n} files', { k: tops.length, n: count }),
    )
    if (dest === this.parent) this.sel = new Set(tops.map((x) => x.id))
    await this.refresh()
    for (const top of tops) await this.offer(top.id, top.name, false)
  }

  /** Asks the browser for a folder: its files carry the path from the folder (`webkitRelativePath`). */
  private pickDirectory() {
    this.dirPicker?.remove()
    const input = h('input', { type: 'file', multiple: true, hidden: true, webkitdirectory: '' })
    this.dirPicker = input
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])]
      input.remove()
      if (this.dirPicker === input) this.dirPicker = null
      void this.uploadTree(treeOfFiles(files), this.parent)
    })
    document.body.append(input)
    input.click()
  }

  /** The apps that recognise a folder (`[[folder_profiles]]`), as notices; `say`: also tell when none does. */
  private async offer(id: string, name: string, say: boolean) {
    let found: FolderSuggestion[] = []
    try {
      found = await this.msk.files.profiles(id)
    } catch (e) {
      if (say) this.msk.toast(errMsg(e), true)
      return
    }
    for (const s of found) this.suggest(name, s)
    if (say && !found.length) this.msk.toast(t('No app recognises “{name}”', { name }))
  }

  private async useElsewhere(id: string, name: string) {
    await this.offer(id, name, true)
  }

  /** Unpacks zip archives into `dest`, each into a new folder named after it, or straight into `dest`. */
  private async unpack(zips: File[], dest: string | null, intoFolder: boolean, taken: Set<string>, destName: string) {
    const label = h('span', { class: 'lbl' })
    const pct = h('span', { class: 'pct' })
    const fill = h('i')
    const box = h('div', { class: 'fm-up' }, h('div', { class: 'r' }, label, pct), h('div', { class: 'bar' }, fill))
    this.progress.append(box)
    const made: string[] = []
    const found: { name: string; s: FolderSuggestion }[] = []
    const errs = await this.seq(zips, async (z) => {
      label.textContent = t('Unpacking “{name}”…', { name: z.name })
      pct.textContent = ''
      fill.style.width = '100%'
      const stem = z.name.replace(/\.zip$/i, '')
      const folder = intoFolder ? (taken.has(stem) ? freeName(stem, taken, true) : stem) : undefined
      if (folder) taken.add(folder)
      const r = await this.msk.files.unzip(z, { parent: dest, folder, conflict: 'fail' })
      if (r.folder) made.push(r.folder.id)
      for (const s of r.suggestions) found.push({ name: r.folder?.name ?? destName, s })
    })
    setTimeout(() => box.remove(), 600)
    const here = dest === this.parent
    this.report(
      errs,
      zips.length === 1
        ? t(here ? '“{name}” unpacked' : '“{name}” unpacked into “{dest}”', { name: zips[0].name, dest: destName })
        : t(here ? '{n} archives unpacked' : '{n} archives unpacked into “{dest}”', { n: zips.length, dest: destName }),
    )
    if (here && made.length) this.sel = new Set(made)
    await this.refresh()
    for (const f of found) this.suggest(f.name, f.s)
  }

  /** A notice that a folder just unpacked looks like something a plugin knows, with the way to take it there. */
  private suggest(name: string, s: FolderSuggestion) {
    const open = h('button', { type: 'button', class: 'msk-btn' }, t('Open in {app}', { app: s.plugin_label }))
    const dismiss = h('button', { type: 'button', class: 'msk-btn ghost' }, t('Dismiss'))
    const box = h(
      'div',
      { class: 'fm-up fm-note', role: 'status' },
      h('div', { class: 'r' }, h('span', { class: 'lbl' }, t('“{name}” looks like a {label}', { name, label: s.labels?.[getLang()] ?? s.label })), open, dismiss),
    )
    open.onclick = () => {
      this.msk.open(s.plugin, s.at).then(
        () => box.remove(),
        (e) => this.msk.toast(errMsg(e), true),
      )
    }
    dismiss.onclick = () => box.remove()
    this.progress.append(box)
  }

  // ------------------------------------------------------------ selection

  private click(id: string, ev: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; toggle?: boolean }) {
    const ids = this.sorted().map((e) => e.id)
    if (ev.shiftKey && this.anchor && ids.includes(this.anchor)) {
      const a = ids.indexOf(this.anchor)
      const b = ids.indexOf(id)
      if (!(ev.ctrlKey || ev.metaKey || ev.toggle)) this.sel.clear()
      ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => this.sel.add(x))
    } else if (ev.ctrlKey || ev.metaKey || ev.toggle) {
      if (this.sel.has(id)) this.sel.delete(id)
      else this.sel.add(id)
      this.anchor = id
    } else {
      this.sel = new Set([id])
      this.anchor = id
    }
    this.render()
  }

  // ---------------------------------------------------------------- render

  render() {
    this.renderPlaces()
    this.renderHead()
    this.renderCrumbs()
    this.renderBar()
    this.renderMain()
    this.renderSide()
    this.renderStatus()
  }

  private renderHead() {
    const seg = (v: View, icon: IconName, label: string) => {
      const b = h('button', { type: 'button', class: this.prefs.view === v ? 'on' : '', title: label, 'aria-label': label, 'aria-pressed': String(this.prefs.view === v) }, svg(icon))
      b.onclick = () => {
        this.prefs.view = v
        this.savePrefs()
        this.render()
      }
      return b
    }
    this.viewSeg.replaceChildren(seg('list', 'list', t('List')), seg('grid', 'grid', t('Grid')))
    const refresh = h('button', { type: 'button', class: 'msk-btn ghost mini icon', title: t('Refresh'), 'aria-label': t('Refresh') }, svg('refresh'))
    refresh.onclick = () => this.act('refresh')
    // the primary action is the last of the row, the search just left of it; the other actions go before the search
    const more: HTMLElement[] = [refresh]
    const acts: HTMLElement[] = []
    if (this.canCreate) {
      more.push(this.button({ id: 'mkdir', label: t('New folder'), icon: 'folderPlus' }))
      acts.push(this.button({ id: 'upload', label: t('Upload'), icon: 'upload', primary: true }, true))
    }
    this.headMore.replaceChildren(...more)
    this.headActs.replaceChildren(...acts)
  }

  private dropTarget(el: HTMLElement, dest: string | null, canWrite: boolean) {
    el.addEventListener('dragover', (ev) => {
      if (!canWrite) return
      if (this.isOsFiles(ev)) {
        ev.preventDefault()
        ev.stopPropagation()
        ev.dataTransfer!.dropEffect = 'copy'
        el.classList.add('drop')
        return
      }
      if (!this.canDropOn(dest)) return
      ev.preventDefault()
      ev.stopPropagation()
      ev.dataTransfer!.dropEffect = ev.ctrlKey || ev.altKey ? 'copy' : 'move'
      el.classList.add('drop')
    })
    el.addEventListener('dragleave', () => el.classList.remove('drop'))
    el.addEventListener('drop', (ev) => {
      el.classList.remove('drop')
      if (!canWrite) return
      if (this.isOsFiles(ev)) {
        ev.preventDefault()
        ev.stopPropagation()
        this.endOsDrag()
        const dropped = this.collectDrop(ev)
        if (dropped.files.length) void this.upload(dropped.files, dest, dest === this.parent ? this.entries : undefined)
        if (dropped.dirs.length) void this.dropDirs(dropped.dirs, dest)
        return
      }
      if (!this.canDropOn(dest)) return
      ev.preventDefault()
      ev.stopPropagation()
      const items = (this.dragIds ?? []).map((id) => this.byId(id)).filter((e): e is FileEntry => !!e)
      this.dragIds = null
      const copy = ev.ctrlKey || ev.altKey
      if (!copy && !items.every((e) => atLeast(e.my_level, 'manage'))) {
        this.msk.toast(t('You do not have the permission to move these items'), true)
        return
      }
      const name = dest === null ? t('My files') : (this.byId(dest)?.name ?? this.listing?.path.find((p) => p.id === dest)?.name ?? '')
      void this.transfer(items, dest, copy ? 'copy' : 'move', name)
    })
  }

  private renderCrumbs() {
    this.crumbs.hidden = this.place !== 'files' && !this.placeNote
    if (this.place !== 'files') {
      this.crumbs.replaceChildren(h('span', { class: 'msk-badge' }, this.placeNote))
      return
    }
    const path = this.listing?.path ?? []
    const crumb = (id: string | null, name: string, cur: boolean) => {
      const b = h('button', { type: 'button', class: 'fm-crumb' + (cur ? ' cur' : ''), 'aria-current': cur ? 'page' : null }, id ? null : svg('home'), name)
      b.onclick = () => {
        if (!cur) this.go(id)
      }
      // the root is always writable; for the ancestors the server decides
      this.dropTarget(b, id, id === null || !cur || this.canCreate)
      return b
    }
    const up = h('button', { type: 'button', class: 'msk-btn ghost mini icon', title: t('Parent folder (Backspace)'), 'aria-label': t('Parent folder'), disabled: this.parent === null }, svg('up'))
    up.onclick = () => this.goUp()
    const nodes: HTMLElement[] = [up, crumb(null, t('My files'), this.parent === null)]
    path.forEach((p, i) => nodes.push(h('span', { class: 'fm-sep' }, '›'), crumb(p.id, p.name, i === path.length - 1)))
    if (this.listing && this.parent !== null && this.listing.my_level !== 'manage') {
      nodes.push(h('span', { class: 'msk-badge' }, this.listing.my_level === 'read' ? t('read only') : t('edit')))
    }
    this.crumbs.replaceChildren(...nodes)
  }

  private renderBar() {
    const items = this.selected()
    this.bar.classList.toggle('has', items.length > 0)
    if (!items.length) {
      this.bar.replaceChildren(
        h(
          'span',
          { class: 'hint' },
          t('Select an item for the details · double click to open · right click for the menu') + (this.canCreate ? ' · ' + t('drag files here to upload them') : ''),
        ),
      )
      return
    }
    const clear = h('button', { type: 'button', class: 'msk-btn ghost mini icon', 'aria-label': t('Clear the selection'), 'data-tip': t('Clear the selection (Esc)') }, svg('x'))
    clear.onclick = () => this.act('clear')
    this.bar.replaceChildren(
      h('span', { class: 'count' }, plural(items.length, 'item selected', 'items selected')),
      ...this.selectionActions(items).map((a) => this.button(a, false, true)),
      h('div', { class: 'grow' }),
      clear,
    )
  }

  private checkbox(id: string): HTMLButtonElement {
    const on = this.sel.has(id)
    const b = h('button', { type: 'button', class: 'chk' + (on ? ' on' : ''), role: 'checkbox', 'aria-checked': String(on), 'aria-label': t('Select') }, svg('check'))
    b.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.click(id, { toggle: true, shiftKey: ev.shiftKey })
    })
    b.addEventListener('dblclick', (ev) => ev.stopPropagation())
    return b
  }

  private badges(e: FileEntry): (HTMLElement | null)[] {
    if (this.isFav(e.id)) return [h('span', { class: 'fm-star', title: t('Favourite') }, svg('star', 'fill')), ...this.sharedBadge(e)]
    return this.sharedBadge(e)
  }

  private sharedBadge(e: FileEntry): (HTMLElement | null)[] {
    if (this.sharedWithMe(e)) return [h('span', { class: 'msk-badge acc', title: t('Shared with you') }, t('Shared by {name}', { name: e.owner_name }))]
    if (e.shared && e.owner_id === this.me) return [h('span', { class: 'msk-badge', title: t('Shared with others') }, svg('users'), t('Shared'))]
    return []
  }

  private bindItem(el: HTMLElement, e: FileEntry) {
    el.dataset.id = e.id
    el.draggable = true
    el.addEventListener('click', (ev) => {
      this.click(e.id, ev)
      this.root.focus({ preventScroll: true })
    })
    el.addEventListener('dblclick', () => this.openItem(e))
    el.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      if (!this.sel.has(e.id)) {
        this.sel = new Set([e.id])
        this.anchor = e.id
        this.render()
      }
      this.openMenu(ev.clientX, ev.clientY, false)
    })
    el.addEventListener('dragstart', (ev) => {
      if (!this.sel.has(e.id)) {
        this.sel = new Set([e.id])
        this.anchor = e.id
      }
      this.dragIds = [...this.sel]
      ev.dataTransfer?.setData(DRAG_TYPE, JSON.stringify(this.dragIds))
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'copyMove'
      // no render during the drag: recreating the source would cancel dragend
      this.main.querySelectorAll<HTMLElement>('[data-id]').forEach((r) => r.classList.toggle('sel', this.sel.has(r.dataset.id!)))
    })
    el.addEventListener('dragend', () => {
      this.dragIds = null
    })
    if (e.is_dir) this.dropTarget(el, e.id, atLeast(e.my_level, 'write'))
  }

  /** The part of the folder that scrolls: the rows of the table, or the pane itself with the cards. */
  private scroller(): HTMLElement {
    if (this.vl) return this.vl.el
    return this.main.querySelector<HTMLElement>(':scope > .fm-table > tbody') ?? this.main
  }

  /** The foot of the drawn items: «Load more» while there are more, and «N of N» once all of a long folder is drawn. */
  private foot(shown: number, total: number): HTMLElement | null {
    if (total <= PAGE) return null
    const more = shown < total
    return h(
      'div',
      { class: 'msk-morebar fm-foot' },
      h('span', { class: 'msk-count' }, t('{shown} of {total} items', { shown, total })),
      more ? h('button', { type: 'button', class: 'msk-btn ghost msk-more', onclick: () => this.more() }, t('Load more')) : null,
    )
  }

  /** The next page (or up to the item at `index`): drawn again with the scroll position kept. */
  private more(index = -1) {
    const total = this.sorted().length
    if (this.shown >= total && index < 0) return
    this.shown = Math.min(total, index >= 0 ? growFor(this.shown, index) : this.shown + PAGE)
    this.renderMain()
  }

  private renderMain() {
    const full = this.sorted()
    const key = `${this.parent}|${this.filter}|${this.prefs.sortKey}${this.prefs.sortDir}|${this.prefs.view}`
    const sameView = key === this.pageKey
    if (!sameView) {
      this.pageKey = key
      this.shown = PAGE
    }
    const keepTop = sameView ? this.scroller().scrollTop : 0
    this.pager?.disconnect()
    this.pager = null
    this.vl?.destroy()
    this.vl = null
    // a big folder is drawn by a virtual list: the rows in sight only, no pages
    const virt = full.length >= VIRTUAL_FROM
    const list = virt ? [] : full.slice(0, this.shown)
    const foot = virt ? null : this.foot(list.length, full.length)
    const dropzone = h('div', { class: 'fm-dropzone' }, svg('upload'), h('span', null, t('Drop to upload to “{name}”', { name: this.folderName() })))
    let content: HTMLElement | HTMLElement[]
    if (this.loading && !this.listing) {
      content = Array.from({ length: 6 }, (_, s) =>
        h('div', { class: 'fm-skel' }, h('i', { style: 'width:22px;height:22px;border-radius:6px' }), h('i', { style: `width:${30 + ((s * 13) % 40)}%` })),
      )
    } else if (this.loadError) {
      content = h('div', { class: 'fm-empty' }, h('b', null, t('Could not read the folder')), h('span', { class: 'err' }, this.loadError))
    } else if (!full.length) {
      if (this.filter) {
        content = h('div', { class: 'fm-empty' }, h('div', { class: 'big' }, svg('search')), h('b', null, t('No result')), h('span', null, t('No item contains “{text}”', { text: this.filter })))
      } else {
        const here = this.parent === null
        const virtualPlace = this.place !== 'files'
        const es = emptyState({
          art: 'documents',
          title: virtualPlace ? { recent: t('Nothing recent yet'), favourites: t('No favourites yet'), shared: t('Nothing is shared with you'), files: '' }[this.place] : here ? t('You have no files yet') : t('This folder is empty'),
          text: virtualPlace ? { recent: t('The files you add or change show up here.'), favourites: t('Select a file and press F to keep it here.'), shared: t('Files and folders that others share with you show up here.'), files: '' }[this.place] : this.canCreate ? t('Drag files here, or use the buttons below.') : t('You have read-only access'),
          actions: this.canCreate ? [this.button({ id: 'upload', label: t('Upload files'), icon: 'upload', primary: true }, true), this.button({ id: 'mkdir', label: t('New folder'), icon: 'folderPlus' })] : [],
        })
        es.classList.add('fm-empty')
        content = es
      }
    } else if (this.prefs.view === 'grid' && virt) {
      content = [this.virtualGrid(full)]
    } else if (this.prefs.view === 'grid') {
      content = [h(
        'div',
        { class: 'fm-grid' },
        ...list.map((e) => {
          const thumb = this.thumbs.get(e.id)
          const card = h(
            'div',
            { class: 'fm-card' + (this.sel.has(e.id) ? ' sel' : ''), title: e.name },
            this.checkbox(e.id),
            h('div', { class: 'th' }, thumb ? h('img', { src: thumb, alt: '', draggable: 'false' }) : fileIcon(e, true)),
            this.isFav(e.id) ? h('span', { class: 'fm-cardstar', title: t('Favourite') }, svg('star', 'fill')) : null,
            h('div', { class: 'nm2' }, e.name),
            h('div', { class: 'meta' }, e.is_dir ? t('Folder') : fmtSize(e.size)),
            this.sharedWithMe(e) ? h('div', { class: 'meta acc' }, t('Shared by {name}', { name: e.owner_name })) : null,
          )
          this.bindItem(card, e)
          return card
        }),
      )]
      if (foot) content.push(foot)
      this.loadThumbs(list)
    } else {
      const allOn = full.every((e) => this.sel.has(e.id))
      const someOn = !allOn && full.some((e) => this.sel.has(e.id))
      const all = h('button', { type: 'button', class: 'chk' + (allOn ? ' on' : someOn ? ' part' : ''), role: 'checkbox', 'aria-checked': allOn ? 'true' : someOn ? 'mixed' : 'false', 'aria-label': t('Select all') }, someOn ? null : svg('check'))
      all.onclick = (ev) => {
        ev.stopPropagation()
        this.sel = allOn ? new Set() : new Set(full.map((e) => e.id))
        this.render()
      }
      const th = (key: SortKey, label: string, cls = '') => {
        const cur = this.prefs.sortKey === key
        const t = h(
          'th',
          { class: 'sortable ' + cls, 'aria-sort': cur ? (this.prefs.sortDir > 0 ? 'ascending' : 'descending') : 'none', tabindex: 0 },
          label,
          cur ? h('span', { class: 'arr' }, this.prefs.sortDir > 0 ? '↑' : '↓') : null,
        )
        const sort = () => {
          if (cur) this.prefs.sortDir = this.prefs.sortDir > 0 ? -1 : 1
          else {
            this.prefs.sortKey = key
            this.prefs.sortDir = key === 'name' || key === 'kind' ? 1 : -1
          }
          this.savePrefs()
          this.render()
        }
        t.onclick = sort
        t.onkeydown = (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            ev.stopPropagation()
            sort()
          }
        }
        return t
      }
      content = h(
        'table',
        { class: 'fm-table' },
        h('thead', null, h('tr', null, h('th', { class: 'c-chk' }, all), th('name', t('Name')), th('kind', t('Kind'), 'c-kind'), h('th', { class: 'c-owner' }, t('Owner')), th('modified', t('Modified'), 'c-date'), th('size', t('Size'), 'c-size'))),
        h(
          'tbody',
          null,
          ...list.map((e) => {
            const tr = h(
              'tr',
              { class: 'it' + (this.sel.has(e.id) ? ' sel' : '') },
              h('td', { class: 'c-chk' }, this.checkbox(e.id)),
              h('td', null, h('div', { class: 'nm' }, fileIcon(e), h('span', { class: 'n' + (e.is_dir ? ' is-dir' : ''), title: e.name }, e.name), ...this.badges(e))),
              h('td', { class: 'c-kind' }, kindLabel(e)),
              h('td', { class: 'c-owner' }, e.owner_id === this.me ? t('me') : e.owner_name),
              h('td', { class: 'c-date', title: fmtDate(e.modified, true) }, fmtDate(e.modified)),
              h('td', { class: 'c-size' }, e.is_dir ? '—' : fmtSize(e.size)),
            )
            this.bindItem(tr, e)
            return tr
          }),
          foot ? h('tr', { class: 'fm-footrow', 'data-foot': '' }, h('td', { class: 'foot' }, foot)) : null,
        ),
      )
    }
    if (virt && this.prefs.view === 'list' && !Array.isArray(content) && content.matches('table.fm-table')) {
      content.classList.add('virt')
      content.querySelector(':scope > tbody')?.replaceWith(this.virtualRows(full))
    }
    this.main.replaceChildren(...(Array.isArray(content) ? content : [content]), dropzone)
    const sc = this.scroller()
    if (keepTop) sc.scrollTop = keepTop
    // more comes as the foot nears the end of what scrolls (the button stays for the keyboard)
    const el = this.main.querySelector('.fm-foot')
    if (el && list.length < full.length && typeof IntersectionObserver !== 'undefined') {
      this.pager = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && this.more(), { root: sc, rootMargin: '200px' })
      this.pager.observe(el)
    }
  }

  /** The rows of a big folder as a virtual list (the header row of the table stays above it). */
  private virtualRows(full: FileEntry[]): HTMLElement {
    const vl = virtualList({
      count: full.length,
      estimateSize: 44,
      getKey: (i) => full[i]!.id,
      label: this.folderName(),
      render: (i) => {
        const e = full[i]!
        const row = h(
          'div',
          { class: 'it fm-vrow' + (this.sel.has(e.id) ? ' sel' : '') },
          h('div', { class: 'c-chk' }, this.checkbox(e.id)),
          h('div', null, h('div', { class: 'nm' }, fileIcon(e), h('span', { class: 'n' + (e.is_dir ? ' is-dir' : ''), title: e.name }, e.name), ...this.badges(e))),
          h('div', { class: 'c-kind' }, kindLabel(e)),
          h('div', { class: 'c-owner' }, e.owner_id === this.me ? t('me') : e.owner_name),
          h('div', { class: 'c-date', title: fmtDate(e.modified, true) }, fmtDate(e.modified)),
          h('div', { class: 'c-size' }, e.is_dir ? '—' : fmtSize(e.size)),
        )
        this.bindItem(row, e)
        return row
      },
    })
    this.vl = vl
    return vl.el
  }

  /** The cards of a big folder: rows of as many cards as fit, drawn by a virtual list; thumbnails load for the rows in sight. */
  private virtualGrid(full: FileEntry[]): HTMLElement {
    let cols = 1
    const rows = () => Math.ceil(full.length / cols)
    const vl = virtualList({
      count: rows(),
      estimateSize: 150,
      getKey: (i) => full[i * cols]!.id,
      gap: 10,
      label: this.folderName(),
      render: (i) => {
        const part = full.slice(i * cols, i * cols + cols)
        const row = h('div', { class: 'fm-grid fm-vgrid', style: `grid-template-columns: repeat(${cols}, minmax(0, 1fr))` })
        for (const e of part) {
          const thumb = this.thumbs.get(e.id)
          const card = h(
            'div',
            { class: 'fm-card' + (this.sel.has(e.id) ? ' sel' : ''), title: e.name },
            this.checkbox(e.id),
            h('div', { class: 'th' }, thumb ? h('img', { src: thumb, alt: '', draggable: 'false' }) : fileIcon(e, true)),
            this.isFav(e.id) ? h('span', { class: 'fm-cardstar', title: t('Favourite') }, svg('star', 'fill')) : null,
            h('div', { class: 'nm2' }, e.name),
            h('div', { class: 'meta' }, e.is_dir ? t('Folder') : fmtSize(e.size)),
            this.sharedWithMe(e) ? h('div', { class: 'meta acc' }, t('Shared by {name}', { name: e.owner_name })) : null,
          )
          this.bindItem(card, e)
          row.append(card)
        }
        return row
      },
    })
    const thumbsInSight = () => this.loadThumbs(vl.visible().flatMap((i) => full.slice(i * cols, i * cols + cols)))
    let timer: ReturnType<typeof setTimeout> | undefined
    vl.el.addEventListener('scroll', () => {
      clearTimeout(timer)
      timer = setTimeout(thumbsInSight, 120)
    })
    new ResizeObserver(() => {
      const n = columnsFor(vl.el.clientWidth - 24, 132, 10)
      if (n === cols) return
      cols = n
      this.vcols = n
      vl.setCount(rows())
      thumbsInSight()
    }).observe(vl.el)
    this.vl = vl
    return vl.el
  }

  private renderStatus() {
    const files = this.entries.filter((e) => !e.is_dir)
    const dirs = this.entries.length - files.length
    const visible = this.sorted().length
    this.status.replaceChildren(
      h('span', null, `${plural(dirs, 'folder', 'folders')} · ${plural(files.length, 'file', 'files')}`),
      h('span', null, fmtSize(files.reduce((s, e) => s + e.size, 0))),
      ...(this.filter ? [h('span', null, t('filter: {n} visible', { n: visible }))] : []),
    )
  }

  // --------------------------------------------------------- details panel

  private setDetail(d: FileManager['detail']) {
    this.detail?.preview?.dispose()
    this.detail = d
  }

  private renderSide(force = false) {
    const items = this.selected()
    const one = items.length === 1 ? items[0] : null
    const key = one
      ? `1:${one.id}:${one.name}:${one.modified}:${one.size}:${one.my_level}:${one.shared}`
      : items.length
        ? 'n:' + items.map((e) => e.id).join(',')
        : `d:${this.parent}:${this.entries.length}:${this.listing?.my_level}`
    if (!force && key === this.sideKey) return
    this.sideKey = key

    if (one) {
      if (this.detail?.key !== key) {
        this.setDetail({ key })
        if (previewMode(one)) this.loadDetail(one, key)
      }
      this.side.replaceChildren(...this.sideOne(one))
    } else {
      this.setDetail(null)
      this.side.replaceChildren(...(items.length ? this.sideMany(items) : this.sideFolder()))
    }
  }

  private loadDetail(e: FileEntry, key: string) {
    const upd = () => {
      if (this.detail?.key === key) this.renderSide(true)
    }
    loadPreview(this.msk, e, false, upd).then(
      (p) => {
        if (this.detail?.key !== key) return p.dispose()
        this.detail.preview = p
        upd()
        void p.start?.().catch(() => {
          if (this.detail?.key === key) {
            this.detail.preview = undefined
            this.detail.error = t('Preview not available')
            upd()
          }
        })
      },
      (err) => {
        if (this.detail?.key !== key) return
        this.detail.error = errMsg(err)
        upd()
      },
    )
  }

  private acts(list: Action[]): HTMLElement {
    return h(
      'div',
      { class: 'acts' },
      list.map((a) => {
        const b = this.button(a, !!a.primary)
        if (a.primary || a.danger) b.classList.add('wide')
        return b
      }),
    )
  }

  private dl(rows: [string, string | Node | null | undefined][]): HTMLElement {
    return h(
      'dl',
      null,
      rows.filter(([, v]) => v != null && v !== '').flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v as string | Node)]),
    )
  }

  private sideOne(e: FileEntry): HTMLElement[] {
    const d = this.detail
    const mode = previewMode(e)
    let pv: HTMLElement
    if (!mode) pv = h('div', { class: 'pv plain' }, fileIcon(e, true))
    else if (d?.error) pv = h('div', { class: 'pv plain' }, h('div', { class: 'err' }, t('Preview not available'), h('br'), h('small', null, d.error)))
    else if (!d?.preview) pv = h('div', { class: 'pv plain' }, spinner())
    else {
      const zoom = h('button', { type: 'button', class: 'msk-btn ghost mini' }, svg('eye'), t('Open'))
      zoom.onclick = () => this.view(e)
      pv = h('div', { class: 'pv' + (mode === 'text' ? ' text' : '') }, d.preview.node, h('div', { class: 'zoom' }, zoom))
    }
    const m = d?.preview?.meta ?? {}
    const owner = e.owner_id === this.me ? t('You') : e.owner_name
    return [
      pv,
      h('div', { class: 'hd' }, h('div', { class: 'n' }, e.name), h('div', { class: 'k' }, kindLabel(e)), ...this.badges(e)),
      this.dl([
        [t('Size'), e.is_dir ? null : fmtSize(e.size) + (e.size >= 1024 ? ` (${e.size.toLocaleString(locale())} B)` : '')],
        [t('Resolution'), m.dims],
        [t('Lines'), m.lines != null ? m.lines.toLocaleString(locale()) + (m.truncated ? '+' : '') : null],
        [t('Duration'), m.duration],
        [t('Created'), fmtDate(e.created, true)],
        [t('Modified'), fmtDate(e.modified, true)],
        [t('Owner'), owner],
        [t('Your permission'), levelLabel(e.my_level)],
        [t('Shared'), e.shared ? t('Yes') : t('No')],
      ]),
      this.acts(this.selectionActions([e])),
    ]
  }

  private sideMany(items: FileEntry[]): HTMLElement[] {
    const nd = items.filter((e) => e.is_dir).length
    const sz = items.reduce((s, e) => s + (e.is_dir ? 0 : e.size), 0)
    return [
      h('div', { class: 'pv plain' }, h('div', { class: 'fm-stack' }, ...items.slice(0, 3).map((e, i) => h('div', { style: `left:${i * 10}px;top:${i * 8}px` }, fileIcon(e, true))))),
      h('div', { class: 'hd' }, h('div', { class: 'n' }, plural(items.length, 'item selected', 'items selected')), h('div', { class: 'k' }, `${plural(nd, 'folder', 'folders')} · ${plural(items.length - nd, 'file', 'files')}`)),
      this.dl([[t('Size of the files'), fmtSize(sz) + (nd ? ' + ' + t('folders') : '')]]),
      this.acts(this.selectionActions(items)),
    ]
  }

  private sideFolder(): HTMLElement[] {
    const lvl = this.listing?.my_level
    return [
      h('div', { class: 'pv plain' }, fileIcon({ name: '', is_dir: true }, true)),
      h('div', { class: 'hd' }, h('div', { class: 'n' }, this.folderName()), h('div', { class: 'k' }, t('Current folder'))),
      this.dl([
        [t('Items'), String(this.entries.length)],
        [t('Shared with you'), this.parent === null ? String(this.entries.filter((e) => this.sharedWithMe(e)).length) : null],
        [t('Your permission'), this.parent !== null && lvl ? levelLabel(lvl) : null],
      ]),
      this.acts(this.folderActions().filter((a) => a.id !== 'selall' && a.id !== 'refresh')),
    ]
  }

  // ----------------------------------------------------------- thumbnails

  private clearThumbs() {
    for (const u of this.thumbs.values()) if (u) URL.revokeObjectURL(u)
    this.thumbs.clear()
    this.thumbQueue = []
  }

  private loadThumbs(list: FileEntry[]) {
    for (const e of list) {
      if (previewMode(e) === 'image' && kindOf(e) === 'image' && !this.thumbs.has(e.id) && e.size <= THUMB_MAX) {
        this.thumbs.set(e.id, '')
        this.thumbQueue.push(e)
      }
    }
    this.pumpThumbs()
  }

  private pumpThumbs() {
    while (this.thumbBusy < 4 && this.thumbQueue.length) {
      const e = this.thumbQueue.shift()!
      this.thumbBusy++
      this.msk.files
        .blob(e.id)
        .then((b) => {
          if (!this.thumbs.has(e.id)) return
          const type = b.type && !/svg|xml|html/i.test(b.type) ? b.type : 'image/png'
          const u = URL.createObjectURL(new Blob([b], { type }))
          this.thumbs.set(e.id, u)
          const th = this.main.querySelector(`.fm-card[data-id="${CSS.escape(e.id)}"] .th`)
          th?.replaceChildren(h('img', { src: u, alt: '', draggable: 'false' }))
        })
        .catch(() => {
          // the icon stays
        })
        .finally(() => {
          this.thumbBusy--
          this.pumpThumbs()
        })
    }
  }

  // --------------------------------------------------------- context menu

  private openMenu(x: number, y: number, background: boolean) {
    this.closeMenu()
    const items = this.selected()
    const acts = background || !items.length ? this.folderActions() : this.selectionActions(items)
    const menu = h(
      'div',
      { class: 'fm-menu', role: 'menu' },
      acts.map((a) => {
        const b = h('button', { type: 'button', role: 'menuitem', class: a.danger ? 'danger' : '' }, svg(a.icon), h('span', null, a.label), a.kbd ? h('kbd', null, a.kbd) : null)
        b.onclick = (ev) => {
          ev.stopPropagation()
          this.act(a.id)
        }
        return b
      }),
    )
    document.body.append(menu)
    const r = menu.getBoundingClientRect()
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + 'px'
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + 'px'
    this.menu = menu
    menu.querySelector<HTMLElement>('button')?.focus()
  }

  private readonly closeMenu = () => {
    this.menu?.remove()
    this.menu = null
  }

  private readonly onDocDown = (ev: MouseEvent) => {
    if (this.menu && !this.menu.contains(ev.target as Node)) this.closeMenu()
  }

  // ------------------------------------------------------------ drag & drop

  private isOsFiles(ev: DragEvent): boolean {
    const t = ev.dataTransfer?.types
    return !!t && [...t].includes('Files') && !this.dragIds
  }

  private canDropOn(dest: string | null): boolean {
    if (!this.dragIds || dest === this.parent) return false
    if (dest !== null && this.dragIds.includes(dest)) return false
    return true
  }

  private endOsDrag() {
    this.osDragDepth = 0
    this.main.classList.remove('dragover')
  }

  /**
   * What a drop holds, read while the event is still alive: the plain files, and the folders as entries to
   * walk afterwards (the browser gives them only inside the event).
   */
  private collectDrop(ev: DragEvent): { files: File[]; dirs: FileSystemDirectoryEntry[] } {
    const dt = ev.dataTransfer
    const out = { files: [] as File[], dirs: [] as FileSystemDirectoryEntry[] }
    if (!dt) return out
    const items = [...dt.items]
    if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
      for (const it of items) {
        if (it.kind !== 'file') continue
        const entry = it.webkitGetAsEntry()
        const f = it.getAsFile()
        if (entry?.isDirectory) out.dirs.push(entry as FileSystemDirectoryEntry)
        else if (f) out.files.push(f)
      }
    } else {
      out.files.push(...dt.files)
    }
    return out
  }

  private async dropDirs(dirs: FileSystemDirectoryEntry[], dest: string | null) {
    const tree: TreeItem[] = []
    try {
      for (const d of dirs) await walkEntry(d, [], tree)
    } catch (e) {
      this.msk.toast(errMsg(e), true)
      return
    }
    await this.uploadTree(tree, dest)
  }

  private bindMain() {
    const main = this.main
    main.addEventListener('click', (ev) => {
      const t = ev.target as HTMLElement
      if (t === main || t.classList.contains('fm-grid') || t.classList.contains('fm-empty')) {
        if (this.sel.size) {
          this.sel.clear()
          this.render()
        }
      }
    })
    main.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      if (this.sel.size) {
        this.sel.clear()
        this.render()
      }
      this.openMenu(ev.clientX, ev.clientY, true)
    })
    main.addEventListener('dragenter', (ev) => {
      if (this.isOsFiles(ev) && this.canCreate) {
        this.osDragDepth++
        main.classList.add('dragover')
      }
    })
    main.addEventListener('dragleave', (ev) => {
      if (this.isOsFiles(ev) && --this.osDragDepth <= 0) this.endOsDrag()
    })
    main.addEventListener('dragover', (ev) => {
      if (this.isOsFiles(ev) && this.canCreate) {
        ev.preventDefault()
        ev.dataTransfer!.dropEffect = 'copy'
      }
    })
    main.addEventListener('drop', (ev) => {
      if (!this.isOsFiles(ev)) return
      ev.preventDefault()
      this.endOsDrag()
      if (!this.canCreate) return
      const dropped = this.collectDrop(ev)
      if (dropped.files.length) void this.upload(dropped.files, this.parent, this.entries)
      if (dropped.dirs.length) void this.dropDirs(dropped.dirs, this.parent)
    })
  }

  // ------------------------------------------------------------- keyboard

  private readonly onKey = (ev: KeyboardEvent) => {
    if (viewerOpen() || dialogOpen()) return
    if (this.menu) {
      if (ev.key === 'Escape') {
        this.closeMenu()
        ev.preventDefault()
      }
      return
    }
    const t = ev.target as HTMLElement | null
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
    // with the focus on a button, Enter and space activate it
    if (t?.tagName === 'BUTTON' && (ev.key === 'Enter' || ev.key === ' ')) return
    const list = this.sorted()
    const items = this.selected()
    const one = items.length === 1 ? items[0] : null
    const ctrl = ev.ctrlKey || ev.metaKey
    const key = ev.key
    if (key === 'Escape' && items.length) {
      this.sel.clear()
      this.render()
    } else if (key === 'Delete' && items.length) {
      ev.preventDefault()
      void this.remove(items)
    } else if (key === 'F2' && one && atLeast(one.my_level, 'write')) {
      ev.preventDefault()
      this.rename(one)
    } else if (key === 'Enter' && one) {
      ev.preventDefault()
      this.openItem(one)
    } else if (key === ' ' && one && previewable(one)) {
      ev.preventDefault()
      this.view(one)
    } else if ((key === 'Backspace' || (ev.altKey && key === 'ArrowUp')) && this.parent !== null) {
      ev.preventDefault()
      this.goUp()
    } else if (ctrl && key.toLowerCase() === 'a') {
      ev.preventDefault()
      list.forEach((e) => this.sel.add(e.id))
      this.render()
    } else if (ctrl && key.toLowerCase() === 'f') {
      ev.preventDefault()
      this.search.focus()
    } else if (/^Arrow(Up|Down|Left|Right)$/.test(key) && list.length) {
      const horiz = key === 'ArrowLeft' || key === 'ArrowRight'
      if (horiz && this.prefs.view !== 'grid') return
      ev.preventDefault()
      let cols = 1
      const g = this.main.querySelector<HTMLElement>('.fm-grid')
      if (g) cols = Math.max(1, getComputedStyle(g).gridTemplateColumns.split(' ').length)
      const step = horiz ? (key === 'ArrowLeft' ? -1 : 1) : key === 'ArrowUp' ? -cols : cols
      const i = list.findIndex((e) => e.id === this.anchor)
      const ni = i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + step))
      // the item may not be drawn yet: draw the pages up to it, then select it
      if (ni >= this.shown) this.shown = Math.min(list.length, growFor(this.shown, ni))
      this.click(list[ni].id, { shiftKey: ev.shiftKey })
      if (this.vl) {
        this.vl.scrollToIndex(this.prefs.view === 'grid' ? Math.floor(ni / Math.max(1, this.vcols)) : ni)
        requestAnimationFrame(() => this.main.querySelector(`[data-id="${CSS.escape(list[ni].id)}"]`)?.scrollIntoView({ block: 'nearest' }))
      } else this.main.querySelector(`[data-id="${CSS.escape(list[ni].id)}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }
}
