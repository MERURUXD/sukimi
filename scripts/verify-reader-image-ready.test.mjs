import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as tools from '../src/features/reader/pageTools.ts'

const tick = () => new Promise(resolve => setImmediate(resolve))

// 执行实际的白边检测缓存；只替换浏览器的图片、画布与订阅入口。
// 不提供 URL / toBlob：检测只读像素，碰到编码或 Blob 地址会直接报错。
function areaCache({ failed: failedAtStart = false } = {}) {
  let failed = failedAtStart
  // 200×289 的取样：四周留白，内容在 (20,30)–(180,259)
  const pixels = new Uint8ClampedArray(200 * 289 * 4).fill(255)
  for (let y = 30; y < 259; y++) for (let x = 20; x < 180; x++) pixels.fill(20, (y * 200 + x) * 4, (y * 200 + x) * 4 + 3)
  const exports = {}
  const shared = new Map()
  const sizes = new Map()
  const loads = []
  const srcs = []
  const decodes = []
  let samples = 0
  const source = readFileSync(new URL('../src/features/reader/pageImage.ts', import.meta.url), 'utf8')
  class FakeImage {
    naturalWidth = 0
    naturalHeight = 0
    set src(value) {
      this._src = value
      srcs.push(value)
      queueMicrotask(() => {
        if (failed) return this.onerror?.()
        this.naturalWidth = 900
        this.naturalHeight = 1300
        this.onload?.()
      })
    }
    get src() { return this._src }
    // 解码由测试逐个放行，模拟检测还没回来的状态
    decode() {
      return new Promise((resolve, reject) => decodes.push(() => (this.naturalWidth ? resolve() : reject(new Error('虚构坏图')))))
    }
  }
  const ctx = {
    exports,
    Image: FakeImage,
    require: name => {
      if (name === './pageTools') return tools
      if (name === './pageCache') return {
        rememberAspect(url, img) { if (img.naturalWidth) sizes.set(url, { width: img.naturalWidth, height: img.naturalHeight }) },
        pixelSizeOf: url => sizes.get(url),
        forgetWarm(url) { shared.delete(url) },
        forgetAllWarm() { sizes.clear() },
      }
      if (name === './pageDecode') return { forgetDecoded() {}, forgetAllDecoded() {} }
      if (name === './imageLoad') return {
        acquireImage(url) {
          let img = shared.get(url)
          if (!img) {
            img = new FakeImage()
            loads.push(url)
            img.src = url
            shared.set(url, img)
          }
          return img
        },
        forgetAllImages() { shared.clear() },
      }
      if (name === 'react') return { useSyncExternalStore() {} }
      throw new Error(name)
    },
    document: { createElement: () => ({
      getContext: () => ({ drawImage() { samples++ }, getImageData: () => ({ data: pixels }) }),
    }) },
  }
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, ctx)
  const finishOne = async () => {
    await tick()
    const done = decodes.shift()
    if (!done) throw new Error('没有待完成的检测')
    done()
    await tick()
  }
  return {
    ...exports,
    srcs,
    get samples() { return samples },
    loads: url => loads.filter(item => item === url).length,
    remember: (url, width = 900, height = 1300) => sizes.set(url, { width, height }),
    setFailed: value => { failed = value },
    finish: finishOne,
    pendingDecodes: () => decodes.length,
  }
}

test('首屏裁边：检测完成前整页显示且未就绪，完成后按像素给出裁剪区域', async () => {
  const cache = areaCache()
  const v = { crop: true, rtl: false }
  assert.equal(cache.pageArea('page', v), null)
  assert.equal(cache.pageReady('page', v), false)
  await cache.finish()
  assert.equal(cache.pageReady('page', v), true)
  const a = cache.pageArea('page', v)
  assert.equal(a.sourceWidth, 900)
  assert.equal(a.sourceHeight, 1300)
  for (const k of ['x', 'y', 'width', 'height']) assert.ok(Number.isInteger(a[k]), k)
  assert.ok(a.x > 0 && a.y > 0)
  assert.ok(a.x + a.width < 900 && a.y + a.height < 1300)
  assert.equal(cache.samples, 1)
})

test('只拆不裁：知道原图尺寸就直接给出半页，不读像素', () => {
  const cache = areaCache()
  const v = { crop: false, half: 0, rtl: true }
  assert.equal(cache.pageArea('wide', v), undefined, '尺寸未知时占位')
  assert.equal(cache.pageReady('wide', v), false)
  cache.remember('wide', 1800, 1200)
  assert.equal(cache.pageReady('wide', v), true)
  assert.deepEqual({ ...cache.pageArea('wide', v) }, { x: 900, y: 0, width: 900, height: 1200, sourceWidth: 1800, sourceHeight: 1200 })
  assert.deepEqual({ ...cache.pageArea('wide', { ...v, half: 1 }) }, { x: 0, y: 0, width: 900, height: 1200, sourceWidth: 1800, sourceHeight: 1200 })
  assert.equal(cache.loads('wide'), 0)
  assert.equal(cache.samples, 0)
})

test('裁边加拆页：检测完前占位，之后半页落在裁剪框内', async () => {
  const cache = areaCache()
  const v = { crop: true, half: 0, rtl: false }
  assert.equal(cache.pageArea('both', v), undefined)
  await cache.finish()
  const crop = cache.pageArea('both', { crop: true, rtl: false })
  const left = cache.pageArea('both', v)
  const right = cache.pageArea('both', { ...v, half: 1 })
  assert.equal(left.x, crop.x)
  assert.equal(left.y, crop.y)
  assert.equal(left.height, crop.height)
  assert.ok(Math.abs(left.width + right.width - crop.width) <= 1)
  assert.ok(Math.abs(right.x + right.width - (crop.x + crop.width)) <= 1)
})

test('检测失败：整页显示且就绪，未开启处理的页直接就绪', async () => {
  const cache = areaCache({ failed: true })
  const v = { crop: true, rtl: false }
  assert.equal(cache.pageReady('raw', { crop: false, rtl: false }), true)
  assert.equal(cache.pageArea('raw', { crop: false, rtl: false }), null)
  cache.pageArea('failed', v)
  await cache.finish()
  assert.equal(cache.pageReady('failed', v), true)
  assert.equal(cache.pageArea('failed', v), null)
})

test('整页进框（画质增强）：尺寸已知就给出整张区域，不下载、不读像素；裁边检测完前整页显示', async () => {
  const cache = areaCache()
  const v = { crop: false, rtl: false, frame: true }
  assert.equal(cache.pageArea('plain', v), null, '尺寸未知时先按原图显示')
  assert.equal(cache.pageReady('plain', v), true)
  cache.remember('plain')
  assert.deepEqual({ ...cache.pageArea('plain', v) }, { x: 0, y: 0, width: 900, height: 1300, sourceWidth: 900, sourceHeight: 1300 })
  assert.equal(cache.loads('plain'), 0)
  assert.equal(cache.samples, 0)
  const crop = { crop: true, rtl: false, frame: true }
  assert.equal(cache.pageArea('framed', crop), null)
  assert.equal(cache.pageReady('framed', crop), false)
  await cache.finish()
  const a = cache.pageArea('framed', crop)
  assert.ok(a.x > 0 && a.width < 900, '检测完按裁剪区域进框')
})

test('整页进框：没有白边的页给出整张区域，而不是整页显示', async () => {
  const cache = areaCache({ failed: true })
  const v = { crop: true, rtl: false, frame: true }
  cache.pageArea('blank', v)
  await cache.finish()
  assert.equal(cache.pageArea('blank', v), null, '尺寸未知（加载失败）时按原图显示')
  cache.remember('blank')
  assert.deepEqual({ ...cache.pageArea('blank', v) }, { x: 0, y: 0, width: 900, height: 1300, sourceWidth: 900, sourceHeight: 1300 })
})

test('同一页的两半、裁与不裁共用一次下载和一次检测', async () => {
  const cache = areaCache()
  cache.requestPage('kept', { crop: true, rtl: false })
  cache.pageArea('kept', { crop: true, half: 0, rtl: true })
  cache.pageArea('kept', { crop: true, half: 1, rtl: true })
  cache.requestPage('kept', { crop: false, rtl: false })
  await cache.finish()
  cache.pageArea('kept', { crop: true, half: 1, rtl: true })
  assert.equal(cache.loads('kept'), 1)
  assert.equal(cache.samples, 1)
  assert.equal(cache.pendingDecodes(), 0)
})

test('整话刷新：旧检测结果作废，用刚请求到的新图重新检测', async () => {
  const cache = areaCache()
  const v = { crop: true, rtl: false }
  cache.pageArea('old-page', v)
  await cache.finish()
  assert.ok(cache.pageArea('old-page', v))
  const fresh = { naturalWidth: 900, naturalHeight: 1300, decode: () => Promise.resolve() }
  cache.reloadPage('old-page', fresh)
  assert.equal(cache.pageReady('old-page', v), false)
  await tick()
  await tick()
  assert.equal(cache.pageReady('old-page', v), true)
  assert.ok(cache.pageArea('old-page', v))
  assert.equal(cache.loads('old-page'), 1, '不再按旧地址请求')
})

test('检测失败后重试重新请求原图，成功后给出裁剪区域', async () => {
  const cache = areaCache({ failed: true })
  const v = { crop: true, rtl: false }
  const url = 'http://demo.local/page'
  cache.pageArea(url, v)
  await cache.finish()
  assert.equal(cache.pageArea(url, v), null)
  cache.setFailed(false)
  assert.equal(cache.pageUrl(url), url)
  assert.equal(await cache.retryOriginal(url), true)
  assert.equal(cache.srcs.some(src => src === `${url}?reload=1`), true)
  await cache.finish()
  assert.ok(cache.pageArea(url, v))
  // 拆页后重新挂载的图片沿用重试成功的地址，不回到可能留着失败记录的原地址
  assert.equal(cache.pageUrl(url), `${url}?reload=1`)
  assert.equal(await cache.retryOriginal(url), true)
  assert.equal(cache.pageUrl(url), `${url}?reload=2`)
  cache.releaseReaderImages()
  assert.equal(cache.pageUrl(url), url)
})

test('离开阅读器：路上的检测作废，再进来重新下载并检测', async () => {
  const cache = areaCache()
  const v = { crop: true, rtl: false }
  cache.pageArea('page', v)
  await tick()
  cache.releaseReaderImages()
  await cache.finish()
  assert.equal(cache.pageReady('page', v), false, '离开后才回来的结果不写入')
  assert.equal(cache.pageArea('page', v), null)
  await cache.finish()
  assert.equal(cache.loads('page'), 2)
  assert.ok(cache.pageArea('page', v))
})

test('离开后马上重进：旧检测晚到不打乱新一轮，同一页只再检测一次', async () => {
  const cache = areaCache()
  const v = { crop: true, rtl: false }
  cache.pageArea('page', v)
  await tick()
  cache.releaseReaderImages()
  cache.pageArea('page', v)
  await tick()
  await cache.finish()
  assert.equal(cache.pageReady('page', v), false, '旧一轮先回来也不算数')
  await cache.finish()
  assert.equal(cache.pageReady('page', v), true)
  cache.pageArea('page', v)
  assert.equal(cache.pendingDecodes(), 0, '没有第三次检测')
  assert.equal(cache.samples, 2)
})

function decodeModule() {
  const source = readFileSync(new URL('../src/features/reader/pageDecode.ts', import.meta.url), 'utf8')
  const exports = {}
  let finish
  let images = 0
  const cache = new Map()
  // require 在沙箱外执行，必须用这个类，不能写沙箱里的 Image。
  class SharedImage {
    constructor() { images++ }
    decode() { return new Promise(resolve => { finish = resolve }) }
  }
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports,
    Image: SharedImage,
    require(name) {
      if (name !== './imageLoad') throw new Error(name)
      return {
        acquireImage(url) {
          let img = cache.get(url)
          if (!img) {
            img = new SharedImage()
            img.src = url
            cache.set(url, img)
          }
          return img
        },
      }
    },
  })
  return { exports, finish: () => finish(), get images() { return images } }
}


test('首屏与相邻屏共用解码，拿到地址后仍须等待解码完成', async () => {
  const decoded = decodeModule()
  const pending = decoded.exports.decodePage('blob:final')
  assert.equal(decoded.exports.decodePage('blob:final'), pending)
  assert.equal(decoded.images, 1)
  let ready = false
  void pending.then(() => { ready = true })
  await tick()
  assert.equal(ready, false)
  decoded.finish()
  await pending
  assert.equal(ready, true)
})

test('图片损坏：解码失败也结束等待，让阅读器显示失败页', async () => {
  const source = readFileSync(new URL('../src/features/reader/pageDecode.ts', import.meta.url), 'utf8')
  const exports = {}
  class BrokenImage { decode() { return Promise.reject(new Error('虚构坏图')) } }
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports,
    Image: BrokenImage,
    require(name) {
      if (name !== './imageLoad') throw new Error(name)
      return { acquireImage: () => new BrokenImage() }
    },
  })
  await exports.decodePage('broken')
  await exports.decodePage(undefined)
})


function warmModule() {
  const source = readFileSync(new URL('../src/features/reader/pageCache.ts', import.meta.url), 'utf8')
  const exports = {}
  const shared = new Map()
  class SyncImage {
    complete = false
    naturalWidth = 0
    naturalHeight = 0
    set src(_) {
      this.complete = true
      this.naturalWidth = 900
      this.naturalHeight = 1300
    }
    addEventListener() {}
  }
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, {
    exports,
    require(name) {
      if (name === './pageTools') return tools
      if (name !== './imageLoad' && name !== './queries') throw new Error(name)
      if (name === './queries') return {}
      return {
        acquireImage(url) {
          let img = shared.get(url)
          if (!img) {
            img = new SyncImage()
            img.src = url
            shared.set(url, img)
          }
          return img
        },
        forgetImage(url) { shared.delete(url) },
      }
    },
  })
  return exports
}

test('已经预加载过的图不再重复通知宽高比，忘掉之后才会再通知', () => {
  const { warm, forgetWarm, aspectOf } = warmModule()
  const url = 'http://demo.local/warm-once.svg'
  let notices = 0
  const notify = () => { notices++ }
  warm(url, notify)
  warm(url, notify)
  assert.equal(notices, 1)
  assert.equal(aspectOf(url), 900 / 1300)
  forgetWarm(url)
  warm(url, notify)
  assert.equal(notices, 2)
})

test('重新加载本话：绕过旧页列表与浏览器图片缓存，其他章节和客户端不受影响', async () => {
  const { loadPages } = warmModule()
  const calls = []
  const client = { mutate: async ({ variables: { chapterId } }) => {
    calls.push(chapterId)
    return { data: { fetchChapterPages: { pages: chapterId === 1 && calls.filter(id => id === 1).length > 1
      ? ['/page/1?format=webp', '/page/2', 'data:image/svg+xml,demo', 'blob:demo'] : [`/chapter/${chapterId}/error`] } } }
  } }
  const first = await loadPages(client, 1)
  const other = await loadPages(client, 2)
  assert.equal(await loadPages(client, 1), first)
  const fresh = await loadPages(client, 1, true)
  assert.match(fresh[0], /^\/page\/1\?format=webp&reload=\d+$/)
  assert.match(fresh[1], /^\/page\/2\?reload=\d+$/)
  assert.equal(fresh[2], 'data:image/svg+xml,demo')
  assert.equal(fresh[3], 'blob:demo')
  assert.equal(await loadPages(client, 1), fresh)
  assert.equal(await loadPages(client, 2), other)
  assert.deepEqual(calls, [1, 2, 1])
  const second = await loadPages(client, 1, true)
  assert.notEqual(second[0], fresh[0])
  const separate = { mutate: async () => ({ data: { fetchChapterPages: { pages: ['/separate'] } } }) }
  assert.equal((await loadPages(separate, 1))[0], '/separate')
})

test('重新加载本话：旧预取迟到失败不会删除新列表，刷新失败后仍能重试', async () => {
  const { loadPages } = warmModule()
  let rejectOld
  let fail = false
  let calls = 0
  const client = { mutate: () => {
    calls++
    if (calls === 1) return new Promise((_, reject) => { rejectOld = reject })
    return fail ? Promise.reject(new Error('虚构网络故障')) : Promise.resolve({ data: { fetchChapterPages: { pages: ['/fresh'] } } })
  } }
  const pending = loadPages(client, 1)
  const fresh = await loadPages(client, 1, true)
  rejectOld(new Error('旧预取失败'))
  await assert.rejects(pending)
  assert.equal(await loadPages(client, 1), fresh)
  fail = true
  await assert.rejects(loadPages(client, 1, true))
  fail = false
  assert.equal((await loadPages(client, 1)).length, 1)
  assert.equal(calls, 4)
})

