import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInContext } from 'node:vm'
import ts from 'typescript'

const code = ts.transpileModule(readFileSync(new URL('../src/lib/readerTransition.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText

/**
 * 在 jsdom 里执行正式的 readerTransition。浏览器转场换成最小替身：先跑更新回调，ready 后挂动画，稍后结束。
 * 动画只记下目标伪元素和是否被取消。全部是虚构地址。
 */
async function setup() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><main><a href="/manga/1/chapter/2">第 2 话</a></main></body></html>', {
    url: 'http://localhost/manga/1',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  const w = dom.window
  const anims = []
  w.Element.prototype.animate = function (_frames, opts) {
    const a = { pseudo: opts?.pseudoElement, cancelled: false, cancel() { a.cancelled = true } }
    anims.push(a)
    return a
  }
  w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 200, height: 40, right: 300, bottom: 140, x: 100, y: 100 })
  w.getComputedStyle = () => ({ borderTopLeftRadius: '12px', visibility: 'visible' })
  w.matchMedia = () => ({ matches: false })
  w.CSS = { escape: (s) => s }
  w.document.startViewTransition = (arg) => {
    const update = typeof arg === 'function' ? arg : arg?.update
    let end
    const finished = new Promise((resolve) => { end = resolve })
    const updateCallbackDone = Promise.resolve().then(() => update?.())
    updateCallbackDone.then(() => setTimeout(end, 20))
    return { ready: updateCallbackDone.then(() => {}), finished, updateCallbackDone, skipTransition() {} }
  }
  w.require = (name) => {
    if (name === '@/design/motion') return { readerVt: { ready: 0.01, enter: { response: 0.36, damping: 0.86, max: 0.4 }, exit: { response: 0.3, damping: 0.95, max: 0.36 }, radius: 24, depth: 0.04 } }
    if (name === '@/design/settings') return { useAppearance: { getState: () => ({ readerMotion: true }) } }
    throw new Error(`未替换的依赖：${name}`)
  }
  const mod = { exports: {} }
  runInContext(`(function (exports, require) {${code}\n})`, dom.getInternalVMContext())(mod.exports, w.require)
  mod.exports.installReaderTransition('')
  w.addEventListener('click', (e) => e.preventDefault())
  // 和 React Router 一样：先改地址，再调 startViewTransition，回调里换页面
  const navigate = async (path, render) => {
    w.history.pushState(null, '', path)
    const vt = w.document.startViewTransition(render)
    await vt.finished
    await new Promise((r) => setTimeout(r, 0))
  }
  return { w, anims, navigate, close: () => dom.window.close() }
}

test('进出阅读器的伪元素动画在转场结束后取消，不残留到下一次转场（如主题切换）', async () => {
  const t = await setup()
  try {
    const main = t.w.document.querySelector('main')
    main.querySelector('a').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await t.navigate('/manga/1/chapter/2', () => { main.innerHTML = '<div data-reader-root="1:2"></div>' })
    assert.ok(t.anims.length >= 2, '进入时挂了动画')
    assert.deepEqual(t.anims.filter((a) => !a.cancelled).map((a) => a.pseudo), [], '进入转场结束后全部取消')
    assert.equal(t.w.document.documentElement.hasAttribute('data-reader-vt'), false)

    const before = t.anims.length
    await t.navigate('/manga/1', () => { main.innerHTML = '<a href="/manga/1/chapter/2">第 2 话</a>' })
    assert.ok(t.anims.length > before, '退出时挂了动画')
    assert.deepEqual(t.anims.filter((a) => !a.cancelled).map((a) => a.pseudo), [], '退出转场结束后全部取消')
  } finally {
    t.close()
  }
})
