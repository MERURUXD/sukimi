import { useEffect, type RefObject } from 'react'
import { enhanceInto, maxTextureSize } from './enhance'
import { enhanceSize, type Area } from './pageTools'

/**
 * 一次只处理一页、一页一个任务：上传一页纹理要 10–20ms，几页挤在同一帧里会掉帧。
 * 空闲时再做，翻页动画和滚动优先；超时兜底，连续滚动时也不会一直排不上。
 */
const queue: (() => Promise<void>)[] = []
let busy = false

function pump() {
  if (busy || !queue.length) return
  busy = true
  const next = () => {
    const job = queue.shift()
    if (!job) {
      busy = false
      return
    }
    void job().finally(() => {
      busy = false
      pump()
    })
  }
  if (window.requestIdleCallback) window.requestIdleCallback(next, { timeout: 120 })
  else setTimeout(next, 0)
}

function enqueue(job: () => Promise<void>) {
  queue.push(job)
  pump()
}

function dequeue(job: (() => Promise<void>) | undefined) {
  const i = job ? queue.indexOf(job) : -1
  if (i >= 0) queue.splice(i, 1)
}

/** 窗口缩放、侧栏展开时尺寸连续变化，停稳这么久再重算 */
const RESIZE_SETTLE_MS = 200

/**
 * 把页面增强后画到盖在图片上的画布里，画布的像素尺寸跟显示的设备像素一一对应，浏览器不再缩放。
 * 不需要放大、超出上限或浏览器不支持时清空画布，下面的原图照常显示。
 * 画布跟着组件卸载：PagedView 只挂当前和相邻屏、ScrollView 只给视口附近的页开，范围外的页不留结果。
 */
export function useEnhance(canvas: RefObject<HTMLCanvasElement | null>, image: RefObject<HTMLImageElement | null>, area: Area | null | undefined, src: string | null) {
  const key = area && src ? `${src}|${area.x},${area.y},${area.width},${area.height},${area.sourceWidth},${area.sourceHeight}` : ''
  useEffect(() => {
    const el = canvas.current
    const img = image.current
    if (!el || !img || !area || !src) return
    let alive = true
    let timer = 0
    let job: (() => Promise<void>) | undefined
    let shown = { width: 0, height: 0 }
    // data-enhanced 让下面的原图透明（index.css）：两层都可见时半透明的地方会叠成更不透明
    const clear = () => {
      delete el.dataset.enhanced
      el.width = 0
      el.height = 0
    }
    const run = async () => {
      const out = img.naturalWidth ? enhanceSize(area, shown, maxTextureSize()) : null
      if (!out) return clear()
      // 先在后台解码成位图再上传：直接从 <img> 上传，1800×2600 的页要在主线程上花 30 多毫秒，位图不到 10 毫秒
      const bitmap = await createImageBitmap(img).catch(() => null)
      if (!alive || !bitmap) {
        bitmap?.close()
        if (alive) clear()
        return
      }
      const done = enhanceInto(el, bitmap, area, out.width, out.height)
      bitmap.close()
      if (done) el.dataset.enhanced = ''
      else clear()
    }
    const schedule = () => {
      dequeue(job)
      job = run
      enqueue(job)
    }
    let measured = false
    const ro = new ResizeObserver(([entry]) => {
      const box = entry.devicePixelContentBoxSize?.[0]
      // Safari 没有设备像素尺寸，按 CSS 尺寸乘缩放比估算
      shown = box
        ? { width: box.inlineSize, height: box.blockSize }
        : { width: Math.round(entry.contentRect.width * devicePixelRatio), height: Math.round(entry.contentRect.height * devicePixelRatio) }
      clearTimeout(timer)
      if (measured) timer = window.setTimeout(schedule, RESIZE_SETTLE_MS)
      else schedule()
      measured = true
    })
    try {
      ro.observe(el, { box: 'device-pixel-content-box' })
    } catch {
      ro.observe(el)
    }
    return () => {
      alive = false
      clearTimeout(timer)
      dequeue(job)
      ro.disconnect()
      clear()
    }
    // area 按数值比较：父组件每次渲染都会给出新的对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvas, image, key])
}
