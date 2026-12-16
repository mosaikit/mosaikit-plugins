// The sharing page of a file or a folder (`[ui] share_page = "sharing"`): the Share button of the shell opens it with
// `sharing?resource=<id>` instead of the dialog. One table: a row for each person or group with the level (read, edit,
// manage) and the action of the share (Download), and the public link below. Everything goes through the sharing calls
// of the host (`msk.shares`, `setShare`, `removeShare`, `pickPrincipals`, `publicLink`), so the rules are those of the
// dialog of the shell: the person must manage the item. Every text is a DOM text node.
import { copyText } from '@mosaikit/plugin-api'
import { confirmDialog, el, errText, type Msk, type PublicLinkState, type ShareList, type SharePrincipal } from '@mosaikit/plugin-api'
import { t } from './i18n.ts'

/** The id asked by a `sharing?resource=<id>` place; null for any other place. */
export function sharingTarget(at: string | undefined): string | null {
  const m = /^sharing\?(?:.*&)?resource=([0-9a-fA-F-]{36})(?:&.*)?$/.exec(at ?? '')
  return m ? (m[1] as string) : null
}

type Grant = ShareList['grants'][number]
type Level = Grant['level']
const LEVELS: { level: Level; label: () => string }[] = [
  { level: 'read', label: () => t('Read') },
  { level: 'write', label: () => t('Edit') },
  { level: 'manage', label: () => t('Manage') },
]

/** The principal of a grant, as the sharing calls take it. */
export function principalOf(g: Pick<Grant, 'principal_type' | 'principal_id' | 'builtin'>): SharePrincipal {
  return g.builtin === 'all' ? { type: 'all' } : { type: g.principal_type, id: g.principal_id }
}

/** The actions of a grant with `action` switched on or off, in a stable order. */
export function withAction(actions: string[], action: string, on: boolean): string[] {
  const rest = actions.filter((a) => a !== action)
  return (on ? [...rest, action] : rest).sort()
}

export class SharePage {
  private data: ShareList | null = null
  private link: PublicLinkState | null = null
  /** the address of a link just made: given once by the server, kept on screen until the page is left */
  private fresh = ''
  private error = ''

  constructor(
    private root: HTMLElement,
    private msk: Msk,
    private id: string,
  ) {}

  async start(): Promise<void> {
    this.root.classList.add('fm-share-page')
    await this.load()
  }

  private async load(): Promise<void> {
    try {
      this.error = ''
      this.data = await this.msk.shares(this.id)
      this.link = await this.msk.publicLink.get(this.id).catch(() => ({ active: false }) as PublicLinkState)
    } catch (e) {
      this.data = null
      this.error = errText(e)
    }
    this.render()
  }

  /** One change, then the page is read again: the server decides what the shares are. */
  private async run(work: () => Promise<unknown>, done?: string): Promise<void> {
    try {
      await work()
      if (done) this.msk.toast(done)
    } catch (e) {
      this.msk.toast(errText(e), true)
    }
    await this.load()
  }

  private render(): void {
    const head = el('h1', { class: 'fm-share-title' }, this.data ? t('Sharing of “{name}”', { name: this.data.resource.title }) : t('Sharing'))
    if (!this.data) {
      this.root.replaceChildren(head, el('p', { class: 'fm-share-note err', role: 'alert' }, this.error || t('Loading…')))
      return
    }
    const d = this.data
    const canDownload = d.actions.includes('download')
    const add = el('button', { type: 'button', class: 'msk-btn', 'data-testid': 'share-add' }, t('Add people or groups…'))
    add.onclick = () => void this.add()
    const rows = d.grants.map((g) => this.row(g, canDownload))
    const table = rows.length
      ? el(
          'table',
          { class: 'fm-share-table', 'data-testid': 'share-table' },
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { scope: 'col' }, t('Person or group')),
              ...LEVELS.map((l) => el('th', { scope: 'col' }, l.label())),
              canDownload ? el('th', { scope: 'col' }, t('Download')) : '',
              el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('Remove'))),
            ),
          ),
          el('tbody', {}, ...rows),
        )
      : el('p', { class: 'fm-share-note' }, t('Only you and who manages it can see this.'))
    this.root.replaceChildren(
      head,
      el('p', { class: 'fm-share-note' }, t('Read: see and open. Edit: also change. Manage: also share and delete. Download: save a copy of the file.')),
      table,
      el('div', { class: 'fm-share-actions' }, add),
      this.linkSection(),
    )
  }

  private row(g: Grant, canDownload: boolean): HTMLElement {
    const who = g.builtin === 'all' ? t('All members') : g.name
    const p = principalOf(g)
    const radios = LEVELS.map((l) => {
      const r = el('input', { type: 'radio', name: `lvl-${g.principal_type}-${g.principal_id}`, 'aria-label': `${who}: ${l.label()}` }) as HTMLInputElement
      r.checked = g.level === l.level
      r.onchange = () => void this.run(() => this.msk.setShare(this.id, { principal: p, level: l.level }))
      return el('td', { class: 'fm-share-tick' }, r)
    })
    const cells: HTMLElement[] = [
      el('th', { scope: 'row' }, el('span', { class: 'fm-share-who' }, who), g.detail ? el('span', { class: 'fm-share-detail' }, g.detail) : ''),
      ...radios,
    ]
    if (canDownload) {
      const c = el('input', { type: 'checkbox', 'aria-label': `${who}: ${t('Download')}` }) as HTMLInputElement
      // the manage level has every action: the tick is shown on and cannot be taken away
      const all = g.level === 'manage'
      c.checked = all || g.actions.includes('download')
      c.disabled = all
      c.onchange = () => void this.run(() => this.msk.setShare(this.id, { principal: p, level: g.level, actions: withAction(g.actions, 'download', c.checked) }))
      cells.push(el('td', { class: 'fm-share-tick' }, c))
    }
    const rm = el('button', { type: 'button', class: 'msk-btn ghost mini', 'aria-label': `${t('Remove')}: ${who}` }, t('Remove'))
    rm.onclick = () => void this.run(() => this.msk.removeShare(this.id, p), t('Sharing removed'))
    cells.push(el('td', {}, rm))
    return el('tr', { 'data-testid': 'share-row' }, ...cells)
  }

  private async add(): Promise<void> {
    const exclude = (this.data?.grants ?? []).map((g) => (g.builtin === 'all' ? { type: 'all' as const, id: '' } : { type: g.principal_type, id: g.principal_id }))
    let picked: SharePrincipal[] = []
    try {
      picked = await this.msk.pickPrincipals({ exclude, title: t('Add people or groups…') })
    } catch (e) {
      this.msk.toast(errText(e), true)
      return
    }
    if (!picked.length) return
    await this.run(async () => {
      for (const principal of picked) await this.msk.setShare(this.id, { principal, level: 'read' })
    })
  }

  private linkSection(): HTMLElement {
    const box = el('section', { class: 'fm-share-link', 'data-testid': 'share-link' }, el('h2', {}, t('Public link')))
    const l = this.link
    if (l?.active) {
      box.append(
        el('p', { class: 'fm-share-note' }, t('Anyone with the link can read it, with no account.')),
        el('p', { class: 'fm-share-note' }, [l.has_password ? t('With a password') : t('No password'), l.expires_at ? t('Expires {date}', { date: l.expires_at.slice(0, 10) }) : t('No expiry set'), t('Opened {n} times', { n: l.views ?? 0 })].join(' · ')),
      )
      const revoke = el('button', { type: 'button', class: 'msk-btn ghost' }, t('Revoke the link'))
      revoke.onclick = () =>
        void (async () => {
          if (await confirmDialog({ title: t('Revoke the link'), text: t('Anyone who has the link will no longer be able to open it. Continue?'), ok: t('Revoke the link'), cancel: t('Cancel'), danger: true })) await this.run(() => this.msk.publicLink.revoke(this.id), t('Link revoked'))
        })()
      box.append(revoke)
    } else {
      box.append(el('p', { class: 'fm-share-note' }, t('Not public. Nobody outside can open it.')))
      const make = el('button', { type: 'button', class: 'msk-btn', 'data-testid': 'share-link-create' }, t('Create the public link'))
      make.onclick = () =>
        void (async () => {
          try {
            this.fresh = (await this.msk.publicLink.create(this.id)).url
          } catch (e) {
            this.msk.toast(errText(e), true)
          }
          await this.load()
        })()
      box.append(make)
    }
    if (this.fresh) {
      const url = this.fresh
      const copy = el('button', { type: 'button', class: 'msk-btn ghost' }, t('Copy link'))
      copy.onclick = () => void copyText(url).then(() => this.msk.toast(t('Link copied')), () => this.msk.toast(t('Could not copy the link'), true))
      box.append(el('p', { class: 'fm-share-url', 'data-testid': 'share-link-url' }, url), copy)
    }
    return box
  }
}
