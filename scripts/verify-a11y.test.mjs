/**
 * 键盘、焦点和读屏这些行为要在 jsdom 里点出来，并且得在加载应用之前装好 document。
 * 现有脚本是纯函数或静态标记，合进同一个文件会让它们依赖这套浏览器替身，所以单独放。
 * 整组用例把 prefers-reduced-motion 设为开启：退出动画时长为 0，焦点才会在关闭后马上回来；
 * 同时也用来确认减少动态时不再停在半路的位移上。
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { ApolloClient, ApolloLink, InMemoryCache, Observable } from '@apollo/client'
import { ApolloProvider } from '@apollo/client/react'
import { act, createElement, Fragment, StrictMode, useState } from 'react'
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const { window } = dom
let reduced = true

const medias = []
window.matchMedia = (query) => {
  const set = new Set()
  const media = {
    get matches() {
      return query.includes('prefers-reduced-motion') ? reduced : false
    },
    media: query,
    onchange: null,
    addEventListener(type, fn) { if (type === 'change') set.add(fn) },
    removeEventListener(type, fn) { set.delete(fn) },
    addListener(fn) { set.add(fn) },
    removeListener(fn) { set.delete(fn) },
    dispatchEvent() {
      for (const fn of set) fn({ matches: media.matches, media: query })
      return true
    },
  }
  medias.push(media)
  return media
}

const g = globalThis
g.window = window
g.document = window.document
g.HTMLElement = window.HTMLElement
g.Element = window.Element
g.SVGElement = window.SVGElement
g.Node = window.Node
g.DocumentFragment = window.DocumentFragment
g.MutationObserver = window.MutationObserver
g.NodeFilter = window.NodeFilter
g.getComputedStyle = window.getComputedStyle.bind(window)
g.history = window.history
g.location = window.location
g.matchMedia = window.matchMedia
// 断言按简体中文写；jsdom 的浏览器语言是 en-US，要显式固定界面语言
g.localStorage = window.localStorage
window.localStorage.setItem('suwayomi-web.locale', 'zh-CN')
if (typeof window.document.elementFromPoint !== 'function') window.document.elementFromPoint = () => null
try {
  g.navigator = window.navigator
} catch {
  Object.defineProperty(g, 'navigator', { configurable: true, get: () => window.navigator })
}
const css = { supports: () => false }
window.CSS = css
g.CSS = css
class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver = ResizeObserver
g.ResizeObserver = ResizeObserver
window.Element.prototype.scrollTo = () => {}
window.Element.prototype.scrollIntoView = () => {}
window.scrollTo = () => {}
window.innerWidth = 390
window.innerHeight = 800
try {
  Object.defineProperty(window.history, 'scrollRestoration', { configurable: true, writable: true, value: 'auto' })
} catch { /* jsdom 已可写 */ }
g.IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import('react-dom/client')
const { createServer } = await import('vite')
const vite = await createServer({
  resolve: { preserveSymlinks: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  appType: 'custom',
  logLevel: 'error',
})
const cache = new Map()
const mod = async (id) => {
  if (!cache.has(id)) cache.set(id, await vite.ssrLoadModule(id))
  return cache.get(id)
}

let root
const host = () => document.getElementById('root')
async function render(node) {
  root = createRoot(host())
  await act(async () => { root.render(node) })
}
async function unmount() {
  if (!root) return
  await act(async () => { root.unmount() })
  root = undefined
  for (const node of [...document.body.children]) if (node.id !== 'root') node.remove()
}
async function cleanup() {
  await act(async () => {
    cache.get('/src/components/ui/Confirm.tsx')?.resetConfirm()
    cache.get('/src/components/ui/toast.tsx')?.clearToasts()
    cache.get('/src/api/live.ts')?.useLive.setState({ queue: [] })
    await new Promise((r) => setTimeout(r, 20))
  })
  await unmount()
}

const named = (el) => (el?.getAttribute?.('aria-label') || el?.textContent || '').replace(/\s+/g, ' ').trim()
const focused = (el) => assert.ok(document.activeElement === el, `焦点在 ${document.activeElement?.tagName || '无'}「${named(document.activeElement).slice(0, 40)}」`)
const press = (key, target = document, init = {}) => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
}
async function until(pred, max = 40) {
  for (let i = 0; i < max; i++) {
    if (pred()) return
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
  assert.ok(pred(), '界面没有在预期时间内稳定')
}
function quietClient() {
  let calls = 0
  const client = new ApolloClient({
    cache: new InMemoryCache(),
    link: new ApolloLink(() => {
      calls += 1
      return new Observable((observer) => { observer.error(new Error('虚构测试不应请求服务端')) })
    }),
  })
  return { client, calls: () => calls }
}
const dialogs = () => document.querySelector('[role="dialog"], [role="alertdialog"]')

// 用可控的本地链路延迟标签响应，复现书库快照先到、标签元数据后到的冷启动。
async function tagClient() {
  const { createCache } = await mod('/src/api/cache.ts')
  const { createDemoData } = await mod('/src/features/demo/data.ts')
  const { buildSchema, executeSync } = await import('graphql')
  const { readFileSync } = await import('node:fs')
  const schema = buildSchema(readFileSync(new URL('../src/api/schema.graphql', import.meta.url), 'utf8'))
  const data = createDemoData(1_700_000_000_000)
  const pending = []
  const writes = []
  const client = new ApolloClient({
    cache: createCache(),
    link: new ApolloLink((op) => new Observable((observer) => {
      const deliver = () => {
        observer.next(executeSync({ schema, rootValue: data, document: op.query, variableValues: op.variables }))
        observer.complete()
      }
      if (op.operationName === 'TagMetas') pending.push({ observer, deliver })
      else {
        if (op.query.definitions.some((d) => d.operation === 'mutation')) writes.push(op.operationName)
        deliver()
      }
    })),
  })
  return { client, data, pending, writes }
}

test('标签编辑：元数据未到前只显示加载，收到后才允许隐藏和添加', async () => {
  const { TagEditor } = await mod('/src/features/tags/TagEditor.tsx')
  const { useAuth } = await mod('/src/api/auth.ts')
  const previous = useAuth.getState()
  useAuth.setState({ status: 'signedIn', user: { id: 7, username: '虚构用户', roles: ['ADMIN'], permissions: [] } })
  const { client, pending, writes } = await tagClient()
  try {
    await render(createElement(ApolloProvider, { client }, createElement(TagEditor, { open: true, mangaId: 1, genre: ['Romance'], onClose() {} })))
    await until(() => pending.length === 1)
    assert.match(document.body.textContent, /正在加载标签/)
    assert.equal(document.querySelector('input'), null)
    assert.equal(document.querySelector('[aria-label="隐藏来源标签「Romance」"]'), null)
    assert.deepEqual(writes, [])
    await act(async () => { pending.shift().deliver() })
    await until(() => document.querySelector('[aria-label="隐藏来源标签「Romance」"]'))
    await act(async () => { document.querySelector('[aria-label="隐藏来源标签「Romance」"]').click() })
    await until(() => writes.includes('SetTags'))
    assert.ok(document.querySelector('[aria-label="恢复来源标签「Romance」"]'))
  } finally {
    await cleanup()
    client.stop()
    useAuth.setState(previous)
  }
})

test('标签编辑：加载失败后不开放写入，重试成功才恢复编辑', async () => {
  const { TagEditor } = await mod('/src/features/tags/TagEditor.tsx')
  const { useAuth } = await mod('/src/api/auth.ts')
  const previous = useAuth.getState()
  useAuth.setState({ status: 'signedIn', user: { id: 7, username: '虚构用户', roles: ['ADMIN'], permissions: [] } })
  const { client, pending, writes } = await tagClient()
  try {
    await render(createElement(ApolloProvider, { client }, createElement(TagEditor, { open: true, mangaId: 1, genre: ['Romance'], onClose() {} })))
    await until(() => pending.length === 1)
    await act(async () => { pending.shift().observer.error(new Error('虚构加载失败')) })
    await until(() => document.querySelector('[role="alert"]'))
    assert.match(document.body.textContent, /标签加载失败/)
    assert.equal(document.querySelector('input'), null)
    assert.deepEqual(writes, [])
    await act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent === '重试').click() })
    await until(() => pending.length === 1)
    await act(async () => { pending.shift().deliver() })
    await until(() => document.querySelector('input'))
    assert.equal(document.querySelector('[role="alert"]'), null)
  } finally {
    await cleanup()
    client.stop()
    useAuth.setState(previous)
  }
})

test('标签搜索：来源原名、归一名都能命中，隐藏的标签两种名字都不能命中', async () => {
  const { matchesSearch, applyView } = await mod('/src/features/library/filtering.ts')
  const m = { id: 1, title: '虚构作品', genre: ['Romance'], categories: { nodes: [] } }
  assert.equal(matchesSearch(m, 'Romance'), true)
  assert.equal(matchesSearch(m, '恋爱'), true)
  const hidden = { add: [], hide: ['Romance'] }
  assert.equal(matchesSearch(m, 'Romance', hidden), false)
  assert.equal(matchesSearch(m, '恋爱', hidden), false)
  const opts = { category: 'all', filters: { unread: 0, downloaded: 0, started: 0, bookmarked: 0, completed: 0, nsfw: 0, shelved: 0 }, sources: [], sort: 'title', desc: false, query: '恋爱', nsfw: () => false, shelf: new Set(), tagPicks: { 恋爱: 1 } }
  assert.deepEqual(applyView([m], opts).map((x) => x.id), [1])
})

test('服务端设置文本框保留输入法草稿，普通回车才保存', async () => {
  const { SText } = await mod('/src/features/settings/fields.tsx')
  const { useAuth } = await mod('/src/api/auth.ts')
  const previous = useAuth.getState()
  const writes = []
  let path = '原路径'
  const client = new ApolloClient({
    cache: new InMemoryCache(),
    link: new ApolloLink((op) => new Observable((observer) => {
      const fragment = op.query.definitions.find((d) => d.kind === 'FragmentDefinition' && d.name.value === 'ServerSettings')
      const settings = () => ({
        ...Object.fromEntries(fragment.selectionSet.selections.map((field) => [field.name.value, null])),
        __typename: 'SettingsType',
        localSourcePath: path,
      })
      if (op.operationName === 'ServerSettings') observer.next({ data: { settings: settings() } })
      else if (op.operationName === 'SetServerSettings') {
        path = op.variables.settings.localSourcePath
        writes.push(path)
        observer.next({ data: { setSettings: { __typename: 'SetSettingsPayload', settings: settings() } } })
      }
      observer.complete()
    })),
  })
  useAuth.setState({ status: 'signedIn', user: { id: 0, username: '虚构用户', legacy: true, roles: ['ADMIN'], permissions: ['MANAGE_SETTINGS'] } })
  try {
    await render(createElement(ApolloProvider, { client }, createElement(SText, { k: 'localSourcePath', label: '本地来源路径' })))
    const input = host().querySelector('input')
    await until(() => !input.disabled && input.value === path)
    input.focus()
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '虚构路径')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    for (const [key, init] of [['Enter', { isComposing: true }], ['Enter', { keyCode: 229 }], ['Escape', { isComposing: true }]]) {
      await act(async () => press(key, input, init))
      focused(input)
      assert.equal(input.value, '虚构路径')
      assert.deepEqual(writes, [])
    }
    await act(async () => press('Enter', input))
    await until(() => writes.length > 0)
    assert.deepEqual(writes, ['虚构路径'])
  } finally {
    await cleanup()
    client.stop()
    useAuth.setState(previous)
  }
})

test('书库：持久化自建标签筛选等待元数据，失败可重试，不先显示空结果', async () => {
  const { LibraryPage } = await mod('/src/features/library/LibraryPage.tsx')
  const { useAuth } = await mod('/src/api/auth.ts')
  const { useLibraryView } = await mod('/src/features/library/store.ts')
  const { tagsKey } = await mod('/src/features/tags/tags.ts')
  const previous = useAuth.getState(), view = useLibraryView.getState()
  useAuth.setState({ status: 'signedIn', user: { id: 7, username: '虚构用户', roles: ['ADMIN'], permissions: [] } })
  useLibraryView.setState({ category: 'all', density: 'list', tags: { 虚构自建标签: 1 }, filters: Object.fromEntries(Object.keys(view.filters).map((key) => [key, 0])), sources: [] })
  const { client, data, pending } = await tagClient()
  data.setGlobalMeta({ input: { meta: { key: tagsKey(7, 1), value: JSON.stringify({ add: ['虚构自建标签'], hide: [] }) } } })
  try {
    await render(createElement(ApolloProvider, { client }, createElement(MemoryRouter, null, createElement(LibraryPage))))
    await until(() => pending.length === 1 && document.body.textContent.includes('书库'))
    assert.doesNotMatch(document.body.textContent, /没有符合|没有匹配|还没有漫画/)
    assert.doesNotMatch(document.body.textContent, /当前显示 0 部/)
    assert.equal(document.querySelector('[href="/manga/1"]'), null)
    await act(async () => { pending.shift().observer.error(new Error('虚构加载失败')) })
    await until(() => document.querySelector('[role="alert"]'))
    assert.match(document.body.textContent, /标签加载失败/)
    assert.doesNotMatch(document.body.textContent, /没有符合|没有匹配/)
    await act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent === '重试').click() })
    await until(() => pending.length === 1)
    await act(async () => { pending.shift().deliver() })
    await until(() => document.body.textContent.includes('当前显示 1 部')).catch(() => assert.fail(document.body.textContent))
    assert.doesNotMatch(document.body.textContent, /没有符合|没有匹配/)
  } finally {
    await cleanup()
    client.stop()
    useLibraryView.setState(view)
    useAuth.setState(previous)
  }
})

test('纵向跳页在图片尺寸变化后保持物理落点，用户滚动后解除', async () => {
  const { ScrollView } = await mod('/src/features/reader/ScrollView.tsx')
  const scroller = { current: null }, jumpTarget = { current: 30 }
  const heights = Array(180).fill(1200)
  const frames = new Map(), resize = []
  let frameId = 0
  const original = {
    rect: window.HTMLElement.prototype.getBoundingClientRect,
    into: window.HTMLElement.prototype.scrollIntoView,
    height: Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientHeight'),
    ro: g.ResizeObserver, io: g.IntersectionObserver,
    raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame,
  }
  const topOf = (i) => heights.slice(0, i).reduce((sum, h) => sum + h, 0)
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const i = this.dataset.i
    const top = i === undefined ? 0 : topOf(Number(i)) - (scroller.current?.scrollTop ?? 0)
    const height = i === undefined ? 800 : heights[Number(i)]
    return { top, bottom: top + height, left: 0, right: 900, width: 900, height }
  }
  window.HTMLElement.prototype.scrollIntoView = function () {
    if (this.dataset.i !== undefined) scroller.current.scrollTop = topOf(Number(this.dataset.i))
  }
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 800 })
  g.ResizeObserver = class { constructor(fn) { resize.push(fn) } observe() {} disconnect() {} }
  g.IntersectionObserver = class { observe() {} disconnect() {} }
  g.requestAnimationFrame = (fn) => { frames.set(++frameId, fn); return frameId }
  g.cancelAnimationFrame = (id) => frames.delete(id)
  const pages = Array.from({ length: 180 }, (_, i) => `https://example.invalid/jump-${i}.png`)
  const props = {
    pages, area: () => null, splits: () => false, startPage: 30,
    settings: { mode: 'vertical', fit: 'original', preload: 2 },
    scrollerRef: scroller, jumpTarget, footer: null,
    onPage() {}, onAspect() {}, onCenter() {}, onScroll() {}, onScrolling() {},
    onInteract() { jumpTarget.current = null },
  }
  const resizeNow = async () => {
    await act(async () => {
      for (const fn of resize) fn()
      const queued = [...frames.values()]
      frames.clear()
      for (const fn of queued) fn()
    })
  }
  try {
    await render(createElement(ScrollView, props))
    assert.equal(scroller.current.scrollTop, 36_000)
    heights.fill(800)
    await act(async () => root.render(createElement(ScrollView, props)))
    assert.equal(scroller.current.scrollTop, 24_000, '裁边后目标前的占位变矮，画面也要重新对齐')
    heights.fill(700)
    await resizeNow()
    assert.equal(scroller.current.scrollTop, 21_000, 'ResizeObserver 捕获的布局变化也要重新对齐')
    const inputs = [
      () => scroller.current.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true })),
      () => scroller.current.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true })),
      ...['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].map(key => () => press(key, scroller.current)),
    ]
    for (const input of inputs) {
      jumpTarget.current = 30
      await act(async () => root.render(createElement(ScrollView, props)))
      await act(async () => input())
      assert.equal(jumpTarget.current, null, '主动滚动解除程序目标')
      scroller.current.scrollTop = 21_400
      await resizeNow()
      assert.equal(scroller.current.scrollTop, 21_400, '用户滚动后不再拉回旧目标')
    }
  } finally {
    await cleanup()
    window.HTMLElement.prototype.getBoundingClientRect = original.rect
    window.HTMLElement.prototype.scrollIntoView = original.into
    if (original.height) Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', original.height)
    else delete window.HTMLElement.prototype.clientHeight
    g.ResizeObserver = original.ro
    g.IntersectionObserver = original.io
    g.requestAnimationFrame = original.raf
    g.cancelAnimationFrame = original.caf
  }
})

after(async () => { await vite.close() })

describe('键盘与读屏', { concurrency: 1, timeout: 120_000 }, () => {
  test('危险确认打开时聚焦取消，Tab 留在框内，关闭后焦点回到触发按钮', async () => {
    const { confirm, ConfirmHost } = await mod('/src/components/ui/Confirm.tsx')
    let answer
    function Harness() {
      return createElement(StrictMode, null,
        createElement('button', { onClick: () => { answer = confirm({ title: '撤销这个码？', ok: '撤销', danger: true }) } }, '撤销这个码'),
        createElement(ConfirmHost),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '撤销这个码')
      trigger.focus()
      await act(async () => { trigger.click() })
      assert.equal(named(document.activeElement), '取消')
      assert.equal(host().inert, true)
      assert.equal(document.querySelector('[role="alertdialog"]').getAttribute('aria-label'), '撤销这个码？')
      const buttons = [...document.querySelectorAll('[role="alertdialog"] button')]
      buttons.at(-1).focus()
      press('Tab')
      assert.equal(named(document.activeElement), '取消')
      buttons[0].focus()
      press('Tab', document, { shiftKey: true })
      assert.equal(named(document.activeElement), '撤销')
      const outside = document.createElement('button')
      outside.textContent = '外面'
      document.body.appendChild(outside)
      outside.focus()
      assert.ok(document.querySelector('[role="alertdialog"]').contains(document.activeElement))
      press('Escape')
      await until(() => !dialogs())
      assert.equal(host().inert, false)
      focused(trigger)
      assert.equal(await answer, false)
    } finally {
      await cleanup()
    }
  })

  test('普通确认聚焦确定，点确定才算同意', async () => {
    const { confirm, ConfirmHost } = await mod('/src/components/ui/Confirm.tsx')
    let answer
    function Harness() {
      return createElement(StrictMode, null,
        createElement('button', { onClick: () => { answer = confirm({ title: '标记已读？' }) } }, '标记已读'),
        createElement(ConfirmHost),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '标记已读')
      trigger.focus()
      await act(async () => { trigger.click() })
      const ok = [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => named(b) === '确定')
      // 关掉时的退出动画若放进不让出时间的 act，动画帧会在同一时刻里无限排下去
      ok.click()
      await until(() => !dialogs())
      assert.equal(await answer, true)
      focused(trigger)
    } finally {
      await cleanup()
    }
  })

  test('叠着的对话框只有最上面一层接键盘，关掉后焦点回到下一层', async () => {
    const { confirm, ConfirmHost } = await mod('/src/components/ui/Confirm.tsx')
    const { Dialog } = await mod('/src/components/ui/Dialog.tsx')
    function Harness() {
      const [open, setOpen] = useState(false)
      return createElement(StrictMode, null,
        createElement('button', { onClick: () => setOpen(true) }, '打开追踪'),
        open && createElement(Dialog, { label: '追踪', onClose: () => setOpen(false) },
          createElement('button', { type: 'button', 'aria-label': '关闭', onClick: () => setOpen(false) }, '关闭'),
          createElement('button', { type: 'button', onClick: () => { void confirm({ title: '解除绑定？', ok: '解除', danger: true }) } }, '解除绑定'),
        ),
        createElement(ConfirmHost),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '打开追踪')
      trigger.focus()
      await act(async () => { trigger.click() })
      assert.equal(named(document.activeElement), '关闭')
      assert.equal(host().inert, true)
      const unbind = [...document.querySelectorAll('button')].find((b) => named(b) === '解除绑定')
      unbind.focus()
      await act(async () => { unbind.click() })
      assert.equal(named(document.activeElement), '取消')
      const layers = [...document.querySelectorAll('[role="presentation"]')]
      assert.equal(layers.length, 2)
      assert.equal(layers[0].inert, true)
      assert.equal(layers[1].inert, false)
      press('Escape')
      await until(() => !document.querySelector('[role="alertdialog"]'))
      assert.equal(named(document.activeElement), '解除绑定')
      assert.ok(document.querySelector('[role="dialog"]'))
      assert.equal(host().inert, true)
      press('Escape')
      await until(() => !dialogs())
      focused(trigger)
      assert.equal(host().inert, false)
    } finally {
      await cleanup()
    }
  })

  test('封面放大打开时焦点在关闭上，背后页面不再可点', async () => {
    const { CoverZoomHost } = await mod('/src/features/manga/CoverZoom.tsx')
    function Harness() {
      const [open, setOpen] = useState(false)
      return createElement(Fragment, null,
        createElement('button', { onClick: () => setOpen(true) }, '看封面'),
        createElement(CoverZoomHost, {
          src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
          title: '虚构封面',
          open,
          onClose: () => setOpen(false),
        }),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '看封面')
      trigger.focus()
      await act(async () => { trigger.click() })
      const dialog = document.querySelector('[role="dialog"]')
      assert.equal(dialog.getAttribute('aria-label'), '虚构封面 的封面')
      assert.equal(named(document.activeElement), '关闭')
      assert.equal(host().inert, true)
      const outside = document.createElement('button')
      outside.textContent = '外面'
      document.body.appendChild(outside)
      outside.focus()
      assert.ok(dialog.contains(document.activeElement))
      press('Escape')
      await until(() => !dialogs())
      focused(trigger)
      assert.equal(host().inert, false)
    } finally {
      await cleanup()
    }
  })

  test('减少动态时确认框、菜单、批量栏和提示不再停在位移途中', async () => {
    const { confirm, ConfirmHost } = await mod('/src/components/ui/Confirm.tsx')
    const { ContextMenu } = await mod('/src/components/ui/ContextMenu.tsx')
    const { BatchBar } = await mod('/src/components/ui/BatchBar.tsx')
    const { Toaster, toast } = await mod('/src/components/ui/toast.tsx')
    function Harness() {
      return createElement(Fragment, null,
        createElement('button', { onClick: () => { void confirm({ title: '减少动态？', danger: true }) } }, '打开'),
        createElement(ConfirmHost),
        createElement(ContextMenu, { at: { x: 8, y: 8 }, onClose() {}, label: '菜单' },
          createElement('button', { type: 'button', role: 'menuitem' }, '一项'),
        ),
        createElement(BatchBar, { open: true, count: 1, unit: '部', onSelectAll() {}, onCancel() {} },
          createElement('button', { type: 'button' }, '标记'),
        ),
        createElement(Toaster),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '打开')
      await act(async () => {
        trigger.click()
        toast('没网', 'error')
      })
      await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
      const glasses = [...document.querySelectorAll('.glass')]
      assert.ok(glasses.length >= 3)
      for (const el of glasses) {
        const style = el.getAttribute('style') || ''
        assert.doesNotMatch(style, /translateY\([^0]/, style)
        assert.doesNotMatch(style, /scale\(0\./, style)
      }
    } finally {
      await cleanup()
    }
  })

  test('减少动态时段控件用静止的选中块，点选会换过去', async () => {
    const { Seg } = await mod('/src/components/ui/Seg.tsx')
    function Harness() {
      const [value, setValue] = useState('a')
      return createElement(Seg, {
        glass: false,
        label: '分段',
        value,
        onChange: setValue,
        items: [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }],
      })
    }
    try {
      await render(createElement(Harness))
      const buttons = [...document.querySelectorAll('[role="group"] button')]
      assert.equal(buttons[0].getAttribute('aria-pressed'), 'true')
      await act(async () => { buttons[1].click() })
      const pressed = document.querySelector('[aria-pressed="true"]')
      assert.ok(pressed === buttons[1])
      const mark = pressed.querySelector('.seg-on')
      assert.ok(mark)
      assert.equal(mark.getAttribute('style'), null)
      assert.equal(buttons[0].querySelector('.seg-on') == null, true)
    } finally {
      await cleanup()
    }
  })

  test('右键菜单用方向键移动，Tab 留在菜单里，关闭后焦点回到触发处', async () => {
    const { ContextMenu, useContextMenu } = await mod('/src/components/ui/ContextMenu.tsx')
    function Harness() {
      const menu = useContextMenu()
      return createElement(Fragment, null,
        createElement('button', { onClick: () => menu.open(20, 20, '虚构') }, '封面'),
        createElement(ContextMenu, { at: menu.menu, onClose: menu.close, label: '漫画操作' },
          createElement('button', { type: 'button', role: 'menuitem' }, '加入书库'),
          createElement('button', { type: 'button', role: 'menuitem' }, '标记已读'),
        ),
      )
    }
    try {
      await render(createElement(Harness))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '封面')
      trigger.focus()
      await act(async () => { trigger.click() })
      const items = () => [...document.querySelectorAll('[role="menuitem"]')]
      focused(items()[0])
      press('ArrowDown')
      focused(items()[1])
      press('ArrowDown')
      focused(items()[0])
      press('End')
      focused(items()[1])
      press('Home')
      focused(items()[0])
      press('Tab')
      focused(items()[1])
      press('Tab', document, { shiftKey: true })
      focused(items()[0])
      press('Escape')
      await act(async () => {})
      focused(trigger)
    } finally {
      await cleanup()
    }
  })

  test('错误提示是警告并可关掉，普通提示不是警告', async () => {
    const { Toaster, toast } = await mod('/src/components/ui/toast.tsx')
    try {
      await render(createElement(Toaster))
      await act(async () => { toast('已保存') })
      const info = document.querySelector('[role="status"]')
      assert.equal(named(info), '已保存')
      assert.equal(document.querySelector('[role="alert"]') == null, true)
      await act(async () => { toast('保存失败', 'error') })
      const alert = document.querySelector('[role="alert"]')
      assert.match(named(alert), /保存失败/)
      const close = [...alert.querySelectorAll('button')].find((b) => named(b) === '关闭')
      assert.ok(close)
      close.click()
      await until(() => !document.querySelector('[role="alert"]'))
      assert.ok(document.querySelector('[role="status"]'))
    } finally {
      await cleanup()
    }
  })

  test('更新标签的读屏名称同时包含更新和下载队列', async () => {
    const { useLive } = await mod('/src/api/live.ts')
    const { MobileTabBar } = await mod('/src/app/MobileTabBar.tsx')
    const { SideNav } = await mod('/src/app/SideNav.tsx')
    useLive.setState({ queue: [{}, {}, {}] })
    try {
      await render(createElement(MemoryRouter, null,
        createElement(Fragment, null, createElement(MobileTabBar), createElement(SideNav)),
      ))
      const links = [...document.querySelectorAll('a[href="/updates"]')]
      assert.equal(links.length, 2)
      for (const link of links) {
        assert.equal(link.getAttribute('aria-label'), '更新，下载队列 3 话')
        assert.match(link.textContent, /更新/)
        const badge = link.querySelector('span[aria-hidden]')
        assert.equal(badge.textContent.trim(), '3')
      }
      await act(async () => { useLive.setState({ queue: [] }) })
      for (const link of document.querySelectorAll('a[href="/updates"]')) {
        assert.equal(link.getAttribute('aria-label'), null)
        assert.match(link.textContent, /更新/)
        assert.equal(link.querySelector('span[aria-hidden]') == null, true)
      }
    } finally {
      await cleanup()
    }
  })

  test('窄屏周历用方向键换日期，面板跟着当前标签走', async () => {
    const { WeekSection } = await mod('/src/features/home/WeekSection.tsx')
    const { client, calls } = quietClient()
    const chapter = {
      id: 1,
      name: '第 1 话',
      chapterNumber: 1,
      sourceOrder: 1,
      fetchedAt: String(Math.floor(Date.now() / 1000)),
      uploadDate: '0',
      isRead: false,
      isDownloaded: false,
      isBookmarked: false,
      lastPageRead: 0,
      pageCount: 0,
      mangaId: 7,
      manga: {
        id: 7,
        title: '虚构周更',
        thumbnailUrl: null,
        source: { id: 'fictional', displayName: '虚构来源' },
        categories: { nodes: [] },
      },
    }
    try {
      await render(createElement(ApolloProvider, { client },
        createElement(MemoryRouter, null,
          createElement(WeekSection, { updates: [chapter], partial: false, reads: [], onRetry() {} }),
        ),
      ))
      const tabs = [...document.querySelectorAll('[role="tab"]')]
      assert.equal(tabs.length, 7)
      const panel = document.querySelector('[role="tabpanel"]')
      assert.equal(tabs[0].getAttribute('aria-selected'), 'true')
      assert.equal(tabs[0].tabIndex, 0)
      assert.equal(tabs[1].tabIndex, -1)
      assert.equal(tabs[0].getAttribute('aria-controls'), panel.id)
      assert.equal(panel.getAttribute('aria-labelledby'), tabs[0].id)
      assert.match(panel.textContent, /虚构周更/)
      tabs[0].focus()
      press('ArrowRight', tabs[0])
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      focused(tabs[1])
      assert.equal(tabs[1].getAttribute('aria-selected'), 'true')
      assert.equal(tabs[1].tabIndex, 0)
      assert.equal(tabs[0].tabIndex, -1)
      assert.equal(panel.getAttribute('aria-labelledby'), tabs[1].id)
      assert.doesNotMatch(panel.textContent, /虚构周更/)
      press('ArrowLeft', tabs[1])
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      focused(tabs[0])
      assert.match(panel.textContent, /虚构周更/)
      press('End', tabs[0])
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      focused(tabs[6])
      press('Home', tabs[6])
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      focused(tabs[0])
      assert.equal(calls(), 0)
      assert.equal(document.querySelector('img') == null, true)
    } finally {
      await cleanup()
    }
  })

  test('跳到内容会把焦点移进主区域，不改网址哈希', async () => {
    const { AppShell } = await mod('/src/app/AppShell.tsx')
    const { client, calls } = quietClient()
    const router = createMemoryRouter([{
      path: '/',
      Component: AppShell,
      children: [{ index: true, Component: () => createElement('p', null, '正文') }],
    }])
    try {
      await render(createElement(ApolloProvider, { client }, createElement(RouterProvider, { router })))
      const link = [...document.querySelectorAll('a')].find((a) => named(a) === '跳到内容')
      const main = document.getElementById('main')
      assert.equal(link.getAttribute('href'), '#main')
      assert.equal(main.tabIndex, -1)
      await act(async () => { link.click() })
      focused(main)
      assert.equal(window.location.hash, '')
      assert.equal(calls(), 0)
    } finally {
      await cleanup()
    }
  })

  test('页面出错的标题会被读屏立刻读出来', async () => {
    const { RouteError } = await mod('/src/app/RouteError.tsx')
    function Boom() { throw new Error('虚构故障') }
    const router = createMemoryRouter([{ path: '/', Component: Boom, errorElement: createElement(RouteError) }])
    const errors = []
    const orig = console.error
    console.error = (...args) => { errors.push(args) }
    try {
      await render(createElement(RouterProvider, { router }))
      assert.equal(named(document.querySelector('[role="alert"]')), '页面出错了')
      assert.match(document.body.textContent, /虚构故障/)
    } finally {
      console.error = orig
      await cleanup()
    }
  })

  test('鼠标停在错误提示上时倒计时暂停，移开才消失', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { Toaster, toast } = await mod('/src/components/ui/toast.tsx')
      await render(createElement(Toaster))
      await act(async () => { toast('先别关', 'error') })
      const alert = document.querySelector('[role="alert"]')
      assert.match(named(alert), /先别关/)
      alert.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
      t.mock.timers.tick(20_000)
      await act(async () => {})
      assert.ok(document.querySelector('[role="alert"]'), '停在提示上时不应自己消失')
      const close = [...document.querySelectorAll('button')].find((b) => named(b) === '关闭')
      close.focus()
      t.mock.timers.tick(20_000)
      await act(async () => {})
      assert.ok(document.querySelector('[role="alert"]'), '焦点在提示上时不应自己消失')
      close.blur()
      alert.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true }))
      t.mock.timers.tick(20_000)
      t.mock.timers.reset()
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      assert.equal(document.querySelector('[role="alert"]') == null, true)
    } finally {
      t.mock.timers.reset()
      await cleanup()
    }
  })

  test('Switch：切换状态、禁用拦截并遵循减少动态效果', async () => {
    const { Switch } = await mod('/src/components/ui/Switch.tsx')
    function Demo() {
      const [on, setOn] = useState(false)
      const [locked, setLocked] = useState(true)
      return createElement(
        Fragment,
        null,
        createElement(Switch, { on, onChange: setOn, label: '演示开关' }),
        createElement(Switch, { on: locked, onChange: setLocked, label: '禁用开关', disabled: true }),
      )
    }
    try {
      await render(createElement(Demo))
      const sw = document.querySelector('[aria-label="演示开关"]')
      const dis = document.querySelector('[aria-label="禁用开关"]')
      assert.equal(sw.getAttribute('role'), 'switch')
      assert.equal(sw.getAttribute('aria-checked'), 'false')
      await act(async () => { sw.click() })
      assert.equal(sw.getAttribute('aria-checked'), 'true')
      await act(async () => { dis.click() })
      assert.equal(dis.getAttribute('aria-checked'), 'true')
    } finally {
      await cleanup()
    }
  })

  test('GlassSlider：保持原生滑块语义、RTL 与交互回调', async () => {
    const { GlassSlider } = await mod('/src/components/ui/GlassSlider.tsx')
    const PointerEvt = window.PointerEvent ?? window.MouseEvent
    const pointer = (type, target, init = {}) => {
      const evt = new PointerEvt(type, { bubbles: true, cancelable: true, button: 0, ...init })
      if (!('pointerId' in evt)) Object.defineProperty(evt, 'pointerId', { value: 1 })
      if (!('pointerType' in evt)) Object.defineProperty(evt, 'pointerType', { value: 'mouse' })
      target.dispatchEvent(evt)
    }
    const changes = []
    function Demo() {
      const [val, setVal] = useState(20)
      return createElement(GlassSlider, {
        value: val,
        min: 1,
        max: 100,
        step: 1,
        rtl: true,
        'aria-label': '跳转页面',
        onChange: (next) => {
          changes.push(next)
          setVal(next)
        },
      })
    }
    reduced = false
    await act(async () => {
      medias.forEach((m) => m.dispatchEvent())
    })
    try {
      await render(createElement(Demo))
      const input = document.querySelector('input[type="range"][aria-label="跳转页面"]')
      assert.ok(input)
      assert.equal(input.min, '1')
      assert.equal(input.max, '100')
      assert.equal(input.style.direction, 'rtl')
      await act(async () => {
        pointer('pointerdown', input)
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '42')
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
        pointer('pointerup', window)
      })
      assert.deepEqual(changes, [42])
      assert.equal(input.value, '42')
    } finally {
      reduced = true
      await act(async () => {
        medias.forEach((m) => m.dispatchEvent())
      })
      await cleanup()
    }
  })

  test('ElasticPress：非 flat 玻璃按钮按压触发形变并回弹清理，减少动态与禁用时跳过', async () => {
    const { Glass } = await mod('/src/components/glass/Glass.tsx')
    const { ElasticButton } = await mod('/src/components/glass/ElasticButton.tsx')
    const PointerEvt = window.PointerEvent ?? window.MouseEvent
    const pointer = (type, target, init = {}) => {
      const evt = new PointerEvt(type, { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10, ...init })
      if (!('pointerId' in evt)) Object.defineProperty(evt, 'pointerId', { value: init.pointerId ?? 1 })
      if (!('pointerType' in evt)) Object.defineProperty(evt, 'pointerType', { value: 'mouse' })
      target.dispatchEvent(evt)
    }
    reduced = false
    await act(async () => {
      medias.forEach((m) => m.dispatchEvent())
    })
    try {
      await render(
        createElement(
          Fragment,
          null,
          createElement(Glass, { as: 'button', type: 'button', 'aria-label': '玻璃按钮' }, '点我'),
          createElement(Glass, { as: 'button', flat: true, type: 'button', 'aria-label': '扁平按钮' }, '扁平'),
          createElement(ElasticButton, { type: 'button', 'aria-label': '工具栏按钮' }, '工具'),
          createElement(ElasticButton, { type: 'button', disabled: true, 'aria-label': '禁用按钮' }, '禁用'),
        ),
      )
      const glassBtn = document.querySelector('[aria-label="玻璃按钮"]')
      const flatBtn = document.querySelector('[aria-label="扁平按钮"]')
      const toolBtn = document.querySelector('[aria-label="工具栏按钮"]')
      const disabledBtn = document.querySelector('[aria-label="禁用按钮"]')

      await act(async () => {
        pointer('pointerdown', glassBtn)
        await new Promise((r) => setTimeout(r, 40))
      })
      assert.equal(glassBtn.getAttribute('data-elastic-press'), 'true')
      assert.match(glassBtn.style.transform, /scale\(/)
      await act(async () => {
        pointer('pointerup', window)
      })
      await until(() => !glassBtn.hasAttribute('data-elastic-press') && glassBtn.style.transform === '', 100)

      await act(async () => {
        pointer('pointerdown', toolBtn)
        await new Promise((r) => setTimeout(r, 40))
      })
      assert.equal(toolBtn.getAttribute('data-elastic-press'), 'true')
      await act(async () => {
        pointer('pointerup', window)
      })
      await until(() => !toolBtn.hasAttribute('data-elastic-press'), 100)

      await act(async () => {
        pointer('pointerdown', flatBtn)
        pointer('pointerdown', disabledBtn)
        await new Promise((r) => setTimeout(r, 30))
      })
      assert.equal(flatBtn.hasAttribute('data-elastic-press'), false)
      assert.equal(disabledBtn.hasAttribute('data-elastic-press'), false)

      reduced = true
      await act(async () => {
        medias.forEach((m) => m.dispatchEvent())
      })
      await act(async () => {
        pointer('pointerdown', glassBtn)
        await new Promise((r) => setTimeout(r, 30))
      })
      assert.equal(glassBtn.hasAttribute('data-elastic-press'), false)
    } finally {
      reduced = true
      await act(async () => {
        medias.forEach((m) => m.dispatchEvent())
      })
      await cleanup()
    }
  })

  test('ContextMenu：接入 belowPoint 定位翻转及淡入淡出/液态双路径动画', async () => {
    const { resolvePointCardRect } = await mod('/src/components/glass/morph/hybridSurface.ts')
    const { ContextMenu, useContextMenu } = await mod('/src/components/ui/ContextMenu.tsx')
    const { useAppearance } = await mod('/src/design/settings.ts')

    // 1. 纯几何定位：常规展开、近底翻转、近右收边、带 avoidRect 避让
    const normal = resolvePointCardRect({ x: 40, y: 100 }, 220, 180)
    assert.deepEqual(normal, { x: 40, y: 100, width: 220, height: 180 })

    const flippedBottom = resolvePointCardRect({ x: 40, y: 760 }, 220, 180)
    assert.deepEqual(flippedBottom, { x: 40, y: 580, width: 220, height: 180 })

    const clampedRight = resolvePointCardRect({ x: 350, y: 100 }, 220, 180)
    assert.deepEqual(clampedRight, { x: 158, y: 100, width: 220, height: 180 })

    const avoided = resolvePointCardRect({ x: 100, y: 700, avoidRect: { x: 100, y: 700, width: 120, height: 40 } }, 220, 180)
    assert.deepEqual(avoided, { x: 100, y: 512, width: 220, height: 180 })

    const origW = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetWidth')
    const origH = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetHeight')
    const prevPopoverMotion = useAppearance.getState().popoverMotion
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() { return this.getAttribute('role') === 'menu' ? 220 : 0 },
    })
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() { return this.getAttribute('role') === 'menu' ? 180 : 0 },
    })

    function Harness({ point, nextPoint }) {
      const menu = useContextMenu()
      return createElement(Fragment, null,
        createElement('button', { type: 'button', onClick: () => menu.open(point.x, point.y, 'demo') }, '右键触发'),
        nextPoint && createElement('button', { type: 'button', onClick: () => menu.open(nextPoint.x, nextPoint.y, 'demo') }, '换位置'),
        createElement(ContextMenu, { at: menu.menu, onClose: menu.close, label: '操作菜单' },
          createElement('button', { type: 'button', role: 'menuitem' }, '查看详情'),
        ),
      )
    }

    reduced = false
    await act(async () => {
      medias.forEach((m) => m.dispatchEvent())
    })
    try {
      // 2. 淡入淡出路径（popoverMotion = false）：belowPoint 翻转，不缩放
      await act(async () => { useAppearance.setState({ popoverMotion: false }) })
      await render(createElement(Harness, { point: { x: 300, y: 760 } }))
      const trigger = [...document.querySelectorAll('button')].find((b) => named(b) === '右键触发')
      trigger.focus()
      await act(async () => { trigger.click() })
      const liteMenu = document.querySelector('[role="menu"]')
      assert.ok(liteMenu)
      assert.equal(liteMenu.style.left, '158px')
      assert.equal(liteMenu.style.top, '580px')
      assert.equal(liteMenu.style.transformOrigin, '')
      assert.ok(!/scale/.test(liteMenu.style.transform), `淡入淡出路径不应缩放：${liteMenu.style.transform}`)
      press('Escape')
      await act(async () => {})
      focused(trigger)
      await cleanup()

      // 3. 液态形变路径（popoverMotion = true）：PointMorphMenuPanel 接入 belowPoint + 200ms 点菜单闭合
      await act(async () => { useAppearance.setState({ popoverMotion: true }) })
      await render(createElement(Harness, { point: { x: 40, y: 120 }, nextPoint: { x: 60, y: 200 } }))
      const triggerMorph = [...document.querySelectorAll('button')].find((b) => named(b) === '右键触发')
      triggerMorph.focus()
      await act(async () => { triggerMorph.click() })
      const morphMenu = document.querySelector('[role="menu"]')
      assert.ok(morphMenu)
      assert.equal(morphMenu.style.left, '40px')
      assert.equal(morphMenu.style.top, '120px')
      assert.equal(morphMenu.getAttribute('data-morphing'), 'true')
      assert.ok(document.querySelector('canvas[aria-hidden="true"]'))
      await until(() => !morphMenu.hasAttribute('data-morphing'), 800)
      press('Escape')
      await act(async () => {})
      focused(triggerMorph)
      await until(() => !document.querySelector('[role="menu"]'), 500)

      // 菜单开着时在别处再次唤出（如键盘菜单键，不经过 pointerdown 关闭）：同一个面板在新位置从头重放展开
      await act(async () => { triggerMorph.click() })
      const reopened = document.querySelector('[role="menu"]')
      await until(() => !reopened.hasAttribute('data-morphing'), 800)
      const repoint = [...document.querySelectorAll('button')].find((b) => named(b) === '换位置')
      repoint.focus()
      await act(async () => { repoint.click() })
      assert.equal(document.querySelector('[role="menu"]'), reopened)
      assert.equal(reopened.style.left, '60px')
      assert.equal(reopened.style.top, '200px')
      assert.equal(reopened.getAttribute('data-morphing'), 'true')
      await until(() => !reopened.hasAttribute('data-morphing'), 800)
      press('Escape')
      await act(async () => {})
      await until(() => !document.querySelector('[role="menu"]'), 500)
    } finally {
      if (origW) Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', origW)
      else delete window.HTMLElement.prototype.offsetWidth
      if (origH) Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', origH)
      else delete window.HTMLElement.prototype.offsetHeight
      await act(async () => { useAppearance.setState({ popoverMotion: prevPopoverMotion }) })
      reduced = true
      await act(async () => {
        medias.forEach((m) => m.dispatchEvent())
      })
      await cleanup()
    }
  })
})

test('阅读页从整页换成裁剪区域时沿用同一个图片元素，框按区域裁掉多余部分', async () => {
  const { ReaderImage } = await mod('/src/features/reader/ReaderImage.tsx')
  const props = { page: 0, url: 'https://example.invalid/crop-page.png', className: 'reader-page block max-h-dvh', style: { maxWidth: '50vw' } }
  try {
    await render(createElement(ReaderImage, { ...props, area: null }))
    const img = host().querySelector('img')
    assert.equal(img.parentElement.className, 'contents', '整页时框不占排版')
    assert.match(img.className, /reader-page/)
    const area = { x: 100, y: 50, width: 400, height: 600, sourceWidth: 900, sourceHeight: 1300 }
    await act(async () => root.render(createElement(ReaderImage, { ...props, area, frameClassName: 'reader-page block', frameStyle: { width: 400 } })))
    assert.equal(host().querySelector('img'), img, '换成裁剪区域不重建图片，不会重新请求')
    const frame = img.parentElement
    assert.match(frame.className, /reader-page/)
    assert.match(frame.className, /overflow-hidden/)
    assert.equal(frame.style.width, '400px')
    assert.doesNotMatch(img.className, /reader-page/, '滤镜只加在框上')
    assert.equal(img.style.left, '-25%')
    assert.equal(img.style.width, '225%')
    assert.equal(parseFloat(img.style.top).toFixed(3), (-50 / 600 * 100).toFixed(3))
    assert.equal(parseFloat(img.style.height).toFixed(3), (1300 / 600 * 100).toFixed(3))
  } finally {
    await cleanup()
  }
})
