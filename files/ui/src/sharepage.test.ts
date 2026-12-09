// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { Msk, type Bridge } from '@mosaikit/plugin-api'
import { SharePage, principalOf, sharingTarget, withAction } from './sharepage.ts'

const ID = '11111111-1111-4111-8111-111111111111'
const grant = (id: string, name: string, level: 'read' | 'write' | 'manage', actions: string[] = [], o: object = {}) => ({ principal_type: 'user', principal_id: id, name, detail: '', level, actions, ...o })

function fake(grants: object[], actions = ['download']) {
  const calls: { op: string; args: any }[] = []
  const bridge = {
    call: async (op: string, args: any) => {
      calls.push({ op, args })
      if (op === 'share.list') return { resource: { id: ID, title: 'Plans', kind: 'folder' }, grants, actions }
      if (op === 'publicLink.get') return []
      return {}
    },
    onEvent: () => () => {},
  } as unknown as Bridge
  return { msk: new Msk(bridge, { public: false, user: { id: 'me', username: 'me', name: 'Me' } }), calls }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
afterEach(() => document.body.replaceChildren())

describe('sharingTarget', () => {
  it('reads the resource of the place and nothing else', () => {
    expect(sharingTarget(`sharing?resource=${ID}`)).toBe(ID)
    expect(sharingTarget(`sharing?x=1&resource=${ID}`)).toBe(ID)
    for (const bad of [undefined, '', 'sharing', `f=${ID}`, 'sharing?resource=nope']) expect(sharingTarget(bad)).toBeNull()
  })
})

describe('helpers', () => {
  it('names the principal of a grant and switches an action', () => {
    expect(principalOf({ principal_type: 'group', principal_id: 'g', builtin: 'all' })).toEqual({ type: 'all' })
    expect(principalOf({ principal_type: 'user', principal_id: 'u' })).toEqual({ type: 'user', id: 'u' })
    expect(withAction([], 'download', true)).toEqual(['download'])
    expect(withAction(['download', 'run'], 'download', false)).toEqual(['run'])
  })
})

describe('SharePage', () => {
  it('shows a row for each person with the level and the download tick', async () => {
    const { msk } = fake([grant('u1', 'Ada', 'write', ['download']), grant('u2', 'Bob', 'read')])
    const root = document.createElement('div')
    document.body.append(root)
    await new SharePage(root, msk, ID).start()
    expect(root.textContent).toContain('Plans')
    const rows = root.querySelectorAll('[data-testid="share-row"]')
    expect(rows).toHaveLength(2)
    const ada = rows[0]!.querySelectorAll('input')
    expect([...ada].map((i) => (i as HTMLInputElement).checked)).toEqual([false, true, false, true])
    const bob = rows[1]!.querySelectorAll('input')
    expect([...bob].map((i) => (i as HTMLInputElement).checked)).toEqual([true, false, false, false])
  })

  it('changes the level and the action through the sharing calls', async () => {
    const { msk, calls } = fake([grant('u2', 'Bob', 'read')])
    const root = document.createElement('div')
    document.body.append(root)
    await new SharePage(root, msk, ID).start()
    const inputs = root.querySelectorAll('input')
    ;(inputs[1] as HTMLInputElement).checked = true
    inputs[1]!.dispatchEvent(new Event('change'))
    await tick()
    expect(calls.find((c) => c.op === 'share.set')?.args).toMatchObject({ id: ID, principal: { type: 'user', id: 'u2' }, level: 'write' })
    ;(inputs[3] as HTMLInputElement).checked = true
    inputs[3]!.dispatchEvent(new Event('change'))
    await tick()
    expect(calls.filter((c) => c.op === 'share.set').pop()?.args).toMatchObject({ level: 'read', actions: ['download'] })
  })

  it('has no download column when the plugin declares no action, and shows a refusal', async () => {
    const { msk } = fake([grant('u2', 'Bob', 'read')], [])
    const root = document.createElement('div')
    await new SharePage(root, msk, ID).start()
    expect(root.querySelectorAll('input[type=checkbox]')).toHaveLength(0)
    const failing = { call: async () => { throw new Error('forbidden') }, onEvent: () => () => {} } as unknown as Bridge
    const r2 = document.createElement('div')
    await new SharePage(r2, new Msk(failing, { public: false, user: { id: 'me', username: 'me', name: 'Me' } }), ID).start()
    expect(r2.querySelector('[role=alert]')).not.toBeNull()
  })
})
