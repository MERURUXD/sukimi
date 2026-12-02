import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { trackCoverLoading } from '../src/lib/coverMotion.ts'
import { onCoverVisibility } from '../src/lib/coverVisibility.ts'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../src/components/manga/CoverImg.tsx', import.meta.url), 'utf8')
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
}).outputText

// 执行正式组件与 React 渲染，只替换登录状态和占位组件；全部使用虚构地址。
function cover({ isDemo = false, isDevLab = false, recentlyApplied = false } = {}) {
  let status = 'checking'
  const useAuth = selector => selector({ status })
  useAuth.getState = () => ({ status })
  const exports = {}
  runInNewContext(code, {
    exports,
    require: name => {
      if (name === '@/api/auth') return {
        useAuth,
        useAuthChecking: () => status === 'checking' && !isDemo && !isDevLab,
        tokenExpiring: () => false,
        tokenRecentlyApplied: () => recentlyApplied,
        refreshAccessToken: () => assert.fail('首屏渲染不应另行续期'),
      }
      if (name === '@/api/userContext') return { resetOnUserContext() {} }
      if (name === '@/lib/coverVisibility') return { onCoverVisibility() {} }
      if (name === '@/components/glass/backdrop') return { useBackdropImage() {} }
      if (name === './CoverSkeleton') return { CoverSkeleton: () => createElement('span', { 'data-placeholder': true }) }
      return require(name)
    },
  })
  return {
    status: value => { status = value },
    render: (src = '/fictional-cover.jpg') => renderToStaticMarkup(createElement(exports.CoverImg, { src, loading: 'lazy' })),
  }
}

test('冷启动先显示占位，写好登录 Cookie 后才给浏览器封面地址', () => {
  const view = cover()
  const waiting = view.render()
  assert.match(waiting, /data-placeholder/)
  assert.doesNotMatch(waiting, /<img|fictional-cover/, '不能留下验证前发出、验证后才报错的图片请求')

  view.status('signedIn')
  const ready = view.render()
  assert.match(ready, /<img/)
  assert.match(ready, /src="\/fictional-cover.jpg"/)
  assert.match(ready, /loading="lazy"/, '保留浏览器懒加载与原地址缓存')
})

test('演示和虚构验收页不等待登录，也不续期', () => {
  for (const mode of [{ isDemo: true }, { isDevLab: true }]) {
    const view = cover(mode)
    assert.match(view.render('data:image/svg+xml,fictional'), /<img/)
  }
})

test('缺封面仍显示占位图标，不伪装成一直加载', () => {
  const view = cover()
  for (const status of ['checking', 'signedIn']) {
    view.status(status)
    const empty = view.render(null)
    assert.match(empty, /<svg/)
    assert.doesNotMatch(empty, /<img|data-placeholder/)
  }
})

test('多张待加载封面共享暂停，滚动停止和全部卸载都恢复并清理', t => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document
  const events = new EventTarget(), attributes = new Set()
  Object.assign(events, {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: timer => clearTimeout(timer),
  })
  globalThis.window = events
  globalThis.document = { documentElement: {
    setAttribute: key => attributes.add(key), removeAttribute: key => attributes.delete(key),
  } }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let first, second, next
  try {
    assert.equal(trackCoverLoading(null), undefined)
    first = trackCoverLoading({})
    second = trackCoverLoading({})
    const paused = () => attributes.has('data-cover-scrolling')
    events.dispatchEvent(new Event('scroll'));assert.ok(paused())
    t.mock.timers.tick(100)
    events.dispatchEvent(new Event('scroll'))
    t.mock.timers.tick(149);assert.ok(paused(), '惯性滚动不应提前恢复')
    t.mock.timers.tick(1);assert.equal(paused(), false, '无 scrollend 时也恢复')
    events.dispatchEvent(new Event('scroll'))
    events.dispatchEvent(new Event('scrollend'));assert.equal(paused(), false)
    first();first()
    events.dispatchEvent(new Event('scroll'));assert.ok(paused(), '还有占位时继续监听')
    second();assert.equal(paused(), false)
    events.dispatchEvent(new Event('scroll'));assert.equal(paused(), false, '全部卸载后不继续监听')
    next = trackCoverLoading({})
    events.dispatchEvent(new Event('scroll'));assert.ok(paused(), '新占位能重新监听')
    next();assert.equal(paused(), false)
    t.mock.timers.tick(200);assert.equal(paused(), false)
  } finally {
    first?.();second?.();next?.()
    t.mock.timers.reset()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})

test('封面可见性只判断一次，支持取消、复用和不支持观察器的浏览器', () => {
  const original = globalThis.IntersectionObserver
  let created = 0, notify
  const observing = new Set()
  globalThis.IntersectionObserver = class {
    constructor(callback) { created++; notify = callback }
    observe(image) { observing.add(image) }
    unobserve(image) { observing.delete(image) }
  }
  try {
    const visible = {}, offscreen = {}, result = []
    onCoverVisibility(visible, value => result.push(['屏内', value]))
    onCoverVisibility(offscreen, value => result.push(['屏外', value]))
    assert.equal(created, 1, '多张封面共用观察器')
    notify([{ target: visible, isIntersecting: true }, { target: offscreen, isIntersecting: false }])
    assert.deepEqual(result, [['屏内', true], ['屏外', false]])
    assert.equal(observing.size, 0, '载入后不继续追踪滚动')
    notify([{ target: visible, isIntersecting: false }])
    assert.equal(result.length, 2, '后续滚动不重播或撤销载入状态')

    const removed = {}, cancel = onCoverVisibility(removed, () => assert.fail('卸载后不应更新'))
    cancel(); cancel()
    notify([{ target: removed, isIntersecting: true }])
    assert.equal(observing.size, 0)

    const reused = {}, cancelOld = onCoverVisibility(reused, () => assert.fail('旧请求不应更新'))
    cancelOld()
    onCoverVisibility(reused, value => result.push(['新地址', value]))
    cancelOld()
    assert.ok(observing.has(reused), '旧清理不取消新请求')
    notify([{ target: reused, isIntersecting: true }])
    assert.deepEqual(result.at(-1), ['新地址', true])
    assert.equal(observing.size, 0)

    delete globalThis.IntersectionObserver
    const cancelFallback = onCoverVisibility({}, value => result.push(['兼容', value]))
    cancelFallback()
    assert.deepEqual(result.at(-1), ['兼容', true], '旧浏览器沿用渐显')
  } finally {
    if (original === undefined) delete globalThis.IntersectionObserver
    else globalThis.IntersectionObserver = original
  }
})

test('CoverFlow 与 coverPalette 在登录校验完成前不触发未鉴权图片请求，失败也不永久锁死缓存', async () => {
  const flowSource = readFileSync(new URL('../src/components/manga/CoverFlow.tsx', import.meta.url), 'utf8')
  const flowCode = ts.transpileModule(flowSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
  }).outputText
  const colorSource = readFileSync(new URL('../src/lib/coverColor.ts', import.meta.url), 'utf8')
  const colorCode = ts.transpileModule(colorSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
  }).outputText

  // 1. CoverFlow 在 checking 期间连 fallback（含静态背景 <img>）都不应提前挂载
  let checking = true
  const flowExports = {}
  runInNewContext(flowCode, {
    exports: flowExports,
    require: name => {
      if (name === '@/api/auth') return { useAuthChecking: () => checking }
      if (name === '@/lib/cn') return { cn: (...xs) => xs.filter(Boolean).join(' ') }
      if (name === '@/components/glass/backdrop') return { registerBackdrop: () => () => {}, swatchTelemetry: () => null }
      if (name === '@/lib/palette') return { extractPalette: () => [] }
      if (name === '@/lib/canvasSnapshot') return { registerRedraw: () => () => {} }
      return require(name)
    },
  })
  const React = require('react')
  const flowWithFailedWebgl = () => {
    // 覆写 useState 让 [failed, setFailed] 初始化为 true（模拟不支持 WebGL 时直接走 fallback 分支）
    const origUseState = React.useState
    let first = true
    React.useState = (init) => {
      if (first) { first = false; return origUseState(true) }
      return origUseState(init)
    }
    try {
      return renderToStaticMarkup(createElement(flowExports.CoverFlow, {
        src: '/fictional-cover.jpg',
        fallback: createElement('img', { src: '/fictional-cover.jpg' }),
      }))
    } finally {
      React.useState = origUseState
    }
  }
  assert.doesNotMatch(flowWithFailedWebgl(), /<img|fictional-cover/, 'checking 期间 CoverFlow 回退层也不能偷跑图片')
  checking = false
  assert.match(flowWithFailedWebgl(), /fictional-cover/, '校验结束后才允许回退层挂载图片')

  // 2. coverPalette 必须等 waitUntilAuthChecked 返回后才建 Image，且 onerror 后允许下次重试
  let releaseAuth
  let authReady = false
  let imageCreated = 0
  let shouldFail = true
  const origImage = globalThis.Image
  const origDocument = globalThis.document
  globalThis.document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4) }) }) }),
  }
  globalThis.Image = class {
    constructor() { imageCreated++ }
    set src(v) {
      queueMicrotask(() => {
        if (shouldFail) this.onerror?.()
        else this.onload?.()
      })
    }
  }
  try {
    const colorExports = {}
    runInNewContext(colorCode, {
      exports: colorExports,
      Image: globalThis.Image,
      document: globalThis.document,
      require: name => {
        if (name === '@/api/auth') return {
          waitUntilAuthChecked: () => authReady ? Promise.resolve(true) : new Promise(r => { releaseAuth = (ok) => { authReady = ok; r(ok) } }),
        }
        if (name === './palette') return { extractPalette: () => [{ rgb: [0.5, 0.4, 0.3], weight: 1 }] }
        return require(name)
      },
    })
    const pending = colorExports.coverPalette('/fictional-cover.jpg')
    await new Promise(r => setTimeout(r, 10))
    assert.equal(imageCreated, 0, 'waitUntilAuthChecked 未解决前不能发起 new Image()')
    releaseAuth(true)
    const first = await pending
    assert.equal(imageCreated, 1)
    assert.deepEqual([...first[0].rgb], [0.2, 0.2, 0.22], '第一次失败回退中性灰')

    // 第二次调用应清掉失败缓存并重新请求成功
    shouldFail = false
    const second = await colorExports.coverPalette('/fictional-cover.jpg')
    assert.equal(imageCreated, 2, 'onerror 不应把失败永久锁进 paletteCache')
    assert.deepEqual([...second[0].rgb], [0.5, 0.4, 0.3])
  } finally {
    if (origImage === undefined) delete globalThis.Image
    else globalThis.Image = origImage
    if (origDocument === undefined) delete globalThis.document
    else globalThis.document = origDocument
  }
})

test('CoverImg 刚写好 Cookie 时若仍收到迟到的 401/错误，重试一次且不重复续期', async () => {
  const { JSDOM } = await import('jsdom')
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    actEnv: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let recentlyApplied = true
  let refreshCalled = 0
  const exports = {}
  runInNewContext(code, {
    exports,
    performance,
    require: name => {
      if (name === '@/api/auth') return {
        useAuth: Object.assign(selector => selector({ status: 'signedIn' }), { getState: () => ({ status: 'signedIn' }) }),
        useAuthChecking: () => false,
        tokenExpiring: () => false,
        tokenRecentlyApplied: () => recentlyApplied,
        refreshAccessToken: () => { refreshCalled++; return Promise.resolve('unused') },
      }
      if (name === '@/api/userContext') return { resetOnUserContext() {} }
      if (name === '@/lib/coverVisibility') return { onCoverVisibility() {} }
      if (name === '@/components/glass/backdrop') return { useBackdropImage() {} }
      if (name === './CoverSkeleton') return { CoverSkeleton: () => createElement('span', { 'data-placeholder': true }) }
      return require(name)
    },
  })

  const rootEl = dom.window.document.getElementById('root')
  const root = createRoot(rootEl)
  try {
    await act(async () => {
      root.render(createElement(exports.CoverImg, { src: '/fictional-cover.jpg' }))
    })
    const firstImg = rootEl.querySelector('img')
    assert.ok(firstImg)

    // 模拟刚完成登录但先前的在途请求返回了迟到的错误：应换新元素重试一次，不调 refreshAccessToken
    await act(async () => {
      firstImg.dispatchEvent(new dom.window.Event('error'))
    })
    const retryImg = rootEl.querySelector('img')
    assert.ok(retryImg, '首次错在刚写入令牌窗口内时应重试一次')
    assert.notEqual(retryImg, firstImg, '通过换 key 重建 <img> 重新发起请求')
    assert.equal(refreshCalled, 0)

    // 重试后再次失败则彻底进入占位图标，不无限循环
    await act(async () => {
      retryImg.dispatchEvent(new dom.window.Event('error'))
    })
    assert.equal(rootEl.querySelector('img'), null)
    assert.ok(rootEl.querySelector('svg'))
  } finally {
    await act(async () => { root.unmount() })
    dom.window.close()
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.actEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.actEnv
  }
})

test('CoverImg 挂载后很快载入的封面（磁盘缓存）直接显示，慢的才在屏内渐显', async () => {
  const { JSDOM } = await import('jsdom')
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = { window: globalThis.window, document: globalThis.document, actEnv: globalThis.IS_REACT_ACT_ENVIRONMENT }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let now = 0
  let observed = 0
  let resetUser = () => {}
  const exports = {}
  runInNewContext(code, {
    exports,
    performance: { now: () => now },
    require: name => {
      if (name === '@/api/auth') return {
        useAuth: Object.assign(selector => selector({ status: 'signedIn' }), { getState: () => ({ status: 'signedIn' }) }),
        useAuthChecking: () => false,
        tokenExpiring: () => false,
        tokenRecentlyApplied: () => false,
        refreshAccessToken: () => Promise.resolve('unused'),
      }
      if (name === '@/api/userContext') return { resetOnUserContext(fn) { resetUser = fn } }
      // 慢载入走可见性判断，这里当作在屏内
      if (name === '@/lib/coverVisibility') return { onCoverVisibility(_image, callback) { observed++; callback(true); return () => {} } }
      if (name === '@/components/glass/backdrop') return { useBackdropImage() {} }
      if (name === './CoverSkeleton') return { CoverSkeleton: () => createElement('span', { 'data-placeholder': true }) }
      return require(name)
    },
  })

  const rootEl = dom.window.document.getElementById('root')
  const root = createRoot(rootEl)
  const mountAndLoad = async (src, delay) => {
    now = 1000
    await act(async () => { root.render(createElement(exports.CoverImg, { key: src, src })) })
    const img = rootEl.querySelector('img')
    assert.equal(img.dataset.cover, 'loading')
    now += delay
    await act(async () => { img.dispatchEvent(new dom.window.Event('load')) })
    return rootEl.querySelector('img').dataset.cover
  }
  try {
    assert.equal(await mountAndLoad('/fictional-cached.jpg', 30), 'done', '几十毫秒载入的按缓存命中，不渐显')
    assert.equal(observed, 0, '缓存命中不再等可见性')
    assert.equal(rootEl.querySelector('[data-placeholder]'), null)
    assert.equal(await mountAndLoad('/fictional-slow.jpg', 800), 'fade', '等了一阵才载入的在屏内渐显')
    assert.equal(observed, 1)

    // 模拟从详情页返回书库：同会话已载入过的封面重挂载后，即使 load 超过 100ms 才送达也不闪骨架、不补渐显
    now = 3000
    await act(async () => { root.render(createElement(exports.CoverImg, { key: 'remount-cached', src: '/fictional-cached.jpg' })) })
    const remountImg = rootEl.querySelector('img')
    assert.equal(remountImg.dataset.cover, 'done', '已载入过的封面重挂载首帧直接显示，不再闪骨架')
    assert.equal(remountImg.getAttribute('decoding'), 'auto')
    assert.equal(rootEl.querySelector('[data-placeholder]'), null)
    now += 250
    await act(async () => { remountImg.dispatchEvent(new dom.window.Event('load')) })
    assert.equal(rootEl.querySelector('img').dataset.cover, 'done', '已载入过的封面延迟 load 也不回退渐显')
    assert.equal(observed, 1)

    // 切换账号重置上下文后，已载入封面记录清空，不再跨账号复用
    resetUser()
    now = 4000
    await act(async () => { root.render(createElement(exports.CoverImg, { key: 'after-switch', src: '/fictional-cached.jpg' })) })
    assert.equal(rootEl.querySelector('img').dataset.cover, 'loading')
  } finally {
    await act(async () => { root.unmount() })
    dom.window.close()
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.actEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.actEnv
  }
})

test('CoverFlow WebGL 池在跨域污染采样画布后回池会重置画布，不连带污染后续同源封面', async () => {
  const { JSDOM } = await import('jsdom')
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Image: globalThis.Image,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    actEnv: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  let webglCreates = 0
  const taintedCanvases = new WeakSet()
  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    LINK_STATUS: 3,
    ARRAY_BUFFER: 4,
    STATIC_DRAW: 5,
    FLOAT: 6,
    TRIANGLES: 7,
    createProgram: () => ({}),
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    attachShader() {},
    bindAttribLocation() {},
    linkProgram() {},
    getProgramParameter: () => true,
    useProgram() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    getUniformLocation: () => ({}),
    uniform3fv() {},
    uniform4fv() {},
    uniform1f() {},
    uniform2f() {},
    uniform4f() {},
    drawArrays() {},
    viewport() {},
    isContextLost: () => false,
    getExtension: () => null,
  }

  const origCreateElement = dom.window.document.createElement.bind(dom.window.document)
  dom.window.document.createElement = (tag, ...rest) => {
    const el = origCreateElement(tag, ...rest)
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = (kind) => {
        if (kind === 'webgl') {
          webglCreates++
          return mockGl
        }
        return {
          clearRect() {},
          drawImage(img) {
            if (String(img?.src ?? '').includes('cross-origin')) taintedCanvases.add(el)
          },
          getImageData() {
            if (taintedCanvases.has(el)) throw new Error('SecurityError: tainted canvas')
            return { data: new Uint8ClampedArray(32 * 32 * 4) }
          },
        }
      }
    }
    return el
  }

  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.Image = class {
    set src(v) {
      this._src = v
      queueMicrotask(() => this.onload?.())
    }
    get src() { return this._src }
    decode() { return Promise.resolve() }
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const flowSource = readFileSync(new URL('../src/components/manga/CoverFlow.tsx', import.meta.url), 'utf8')
  const flowCode = ts.transpileModule(flowSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
  }).outputText
  const flowExports = {}
  let paletteHits = 0
  runInNewContext(flowCode, {
    exports: flowExports,
    document: dom.window.document,
    window: dom.window,
    Image: globalThis.Image,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    performance,
    require: name => {
      if (name === '@/api/auth') return { useAuthChecking: () => false }
      if (name === '@/lib/cn') return { cn: (...xs) => xs.filter(Boolean).join(' ') }
      if (name === '@/components/glass/backdrop') return { registerBackdrop: () => () => {}, swatchTelemetry: () => null }
      if (name === '@/lib/palette') return { extractPalette: () => { paletteHits++; return [{ rgb: [0.4, 0.5, 0.6], weight: 1 }] } }
      if (name === '@/lib/canvasSnapshot') return { registerRedraw: () => () => {} }
      return require(name)
    },
  })

  const rootEl = dom.window.document.getElementById('root')
  const root = createRoot(rootEl)
  try {
    // 1. 跨域封面污染采样画布 -> 触发 fallback，随后卸载回池
    await act(async () => {
      root.render(createElement(flowExports.CoverFlow, {
        src: 'https://cross-origin.example/cover.jpg',
        fallback: createElement('span', { 'data-fallback': true }),
      }))
    })
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    assert.ok(rootEl.querySelector('[data-fallback]'), '跨域污染应回退到 fallback')
    assert.equal(webglCreates, 1)
    await act(async () => { root.render(null) })

    // 2. 再次挂载复用池化 WebGL 上下文，此时应已换新采样画布，同源封面可以正常取色
    await act(async () => {
      root.render(createElement(flowExports.CoverFlow, {
        src: '/same-origin-cover.jpg',
        fallback: createElement('span', { 'data-fallback': true }),
      }))
    })
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
    assert.equal(webglCreates, 1, '应复用池中的 WebGL 上下文')
    assert.equal(paletteHits, 1, '回池重置采样画布后，后续同源封面应成功提取色板')
    assert.equal(rootEl.querySelector('[data-fallback]'), null)
  } finally {
    await act(async () => { root.unmount() })
    dom.window.close()
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.Image === undefined) delete globalThis.Image
    else globalThis.Image = saved.Image
    if (saved.ResizeObserver === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = saved.ResizeObserver
    if (saved.IntersectionObserver === undefined) delete globalThis.IntersectionObserver
    else globalThis.IntersectionObserver = saved.IntersectionObserver
    if (saved.requestAnimationFrame === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = saved.requestAnimationFrame
    if (saved.cancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = saved.cancelAnimationFrame
    if (saved.actEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.actEnv
  }
})
