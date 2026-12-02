/*
 * 全站共用的玻璃背景探针：封面、阅读页和动态背景登记各自的亮度统计，玻璃按自己盖住的区域取样，
 * 再由 Sessile 的可读性求解器决定底色、提亮 / 压暗和逐像素压缩的力度。
 *
 * 探针不读页面渲染结果，只用页面自己能读的图片像素（同源封面；跨域图片画布被污染时
 * measureImageTelemetry 返回 null，就当没有登记）。没有登记的部分按页面底色算。
 * 只有进入视口附近的区域才放进探针：书库一屏外可能有上百张封面，每次取样都要逐个量位置。
 * 没有玻璃开着可读性时（设置默认关闭）只记下登记，不观察、不取样。
 */
import type { Rect } from '@sessile/core'
import {
  linearToSrgb,
  measureTelemetryGrid,
  relativeLuminance,
  srgbLuma,
  type BackdropTelemetry,
  type BackdropTelemetryAccumulator,
  type BackdropTelemetryGrid,
} from '@sessile/core/legibility'
import { createRegionProbe, type BackdropProbe, type RegionProbe } from '@sessile/dom/legibility'
import { useEffect, type RefObject } from 'react'
import { resetOnUserContext } from '@/api/userContext'
import type { Rgb, Swatch } from '@/lib/palette'

type Telemetry = BackdropTelemetry | BackdropTelemetryGrid

/** 纯色的统计：亮度两端相同、没有细节 */
export function colorTelemetry([r, g, b]: Rgb): BackdropTelemetry {
  return {
    lumaHigh: linearToSrgb(relativeLuminance(r, g, b)),
    lumaLow: srgbLuma(r, g, b),
    channelHigh: Math.max(r, g, b),
    channelLow: Math.min(r, g, b),
    chroma: Math.max(r, g, b) - Math.min(r, g, b),
    detail: 0,
  }
}

/**
 * 动态背景只画色板里的颜色（色块之间互相混合），所以两端取各色的极值即可覆盖画面；
 * 色块高度模糊，细节记 0。
 */
export function swatchTelemetry(swatches: readonly Swatch[]): BackdropTelemetry | null {
  const used = swatches.filter((s) => s.weight > 0.02)
  if (!used.length) return null
  const each = used.map((s) => colorTelemetry(s.rgb))
  const total = used.reduce((sum, s) => sum + s.weight, 0)
  return {
    lumaHigh: Math.max(...each.map((t) => t.lumaHigh)),
    lumaLow: Math.min(...each.map((t) => t.lumaLow)),
    channelHigh: Math.max(...each.map((t) => t.channelHigh!)),
    channelLow: Math.min(...each.map((t) => t.channelLow!)),
    chroma: each.reduce((sum, t, i) => sum + t.chroma * used[i]!.weight, 0) / total,
    detail: 0,
  }
}

function pageTelemetry(): BackdropTelemetry {
  const m = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g)
  const rgb: Rgb = m && m.length >= 3 ? [Number(m[0]) / 255, Number(m[1]) / 255, Number(m[2]) / 255] : [0.08, 0.08, 0.09]
  return colorTelemetry(rgb)
}

/** 登记的区域：统计延迟到首次进入视口附近才算，书库里看不到的封面不解码取样 */
interface Region {
  measure: () => Telemetry | null
  telemetry?: Telemetry
  visible: boolean
}

const regions = new Map<Element, Region>()
const listeners = new Set<() => void>()
let inner: RegionProbe | null = null
let io: IntersectionObserver | null = null
let themeObserver: MutationObserver | null = null
let scrollRaf = 0
let deleteQueued = false

const notify = () => {
  for (const fn of listeners) fn()
}

const scheduleScrollNotify = () => {
  if (scrollRaf) return
  if (typeof requestAnimationFrame !== 'function') {
    notify()
    return
  }
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    if (listeners.size > 0) notify()
  })
}

const scheduleDeleteNotify = () => {
  if (deleteQueued) return
  deleteQueued = true
  queueMicrotask(() => {
    deleteQueued = false
    if (listeners.size > 0) notify()
  })
}

function rebuildInner() {
  // 页面底色随主题变化；RegionProbe 的背景在创建时固定，所以整体重建并重放可见区域
  inner = createRegionProbe({ background: pageTelemetry(), eventTarget: null })
  for (const [el, region] of regions) {
    if (region.visible && region.telemetry) inner.set(el, region.telemetry)
  }
}

/** 返回探针内容是否变了；调用方一批处理完再统一通知 */
function show(el: Element, region: Region): boolean {
  region.visible = true
  // 读不到时下次可见再试：换图后元素可能还在加载
  region.telemetry ??= region.measure() ?? undefined
  if (!region.telemetry || !inner) return false
  inner.set(el, region.telemetry)
  return true
}

function startObserving() {
  if (typeof IntersectionObserver === 'undefined') return
  io = new IntersectionObserver(
    (entries) => {
      // 滚动时一批常有十几张封面进出；每次通知都让所有玻璃重新取样，所以整批只通知一次
      let changed = false
      for (const entry of entries) {
        const region = regions.get(entry.target)
        if (!region) continue
        if (entry.isIntersecting) changed = show(entry.target, region) || changed
        else if (region.visible) {
          region.visible = false
          if (inner) inner.delete(entry.target)
          changed = true
        }
      }
      if (changed) notify()
    },
    { rootMargin: '25%' },
  )
  themeObserver = new MutationObserver(() => {
    rebuildInner()
    notify()
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  for (const el of regions.keys()) io.observe(el)
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onScroll)
}

function stopObserving() {
  io?.disconnect()
  themeObserver?.disconnect()
  io = themeObserver = null
  inner = null
  if (scrollRaf) {
    cancelAnimationFrame(scrollRaf)
    scrollRaf = 0
  }
  deleteQueued = false
  for (const region of regions.values()) region.visible = false
  document.removeEventListener('scroll', onScroll, { capture: true })
  window.removeEventListener('resize', onScroll)
}

const onScroll = () => scheduleScrollNotify()

export const glassBackdropProbe: BackdropProbe = {
  sample(rects: readonly Rect[], acc: BackdropTelemetryAccumulator) {
    inner ??= (rebuildInner(), inner)
    inner!.sample(rects, acc)
  },
  observe(invalidate) {
    if (listeners.size === 0) startObserving()
    listeners.add(invalidate)
    return () => {
      listeners.delete(invalidate)
      if (listeners.size === 0) stopObserving()
    }
  },
}

/** 登记一块背景；measure 在可见时才调用，返回 null 表示读不到（跨域、未载入） */
export function registerBackdrop(el: Element, measure: () => Telemetry | null): () => void {
  const region: Region = { measure, visible: false }
  regions.set(el, region)
  io?.observe(el)
  return () => {
    if (regions.get(el) !== region) return
    regions.delete(el)
    io?.unobserve(el)
    if (region.visible && inner) {
      inner.delete(el)
      scheduleDeleteNotify()
    }
  }
}

const MAX_IMAGE_TELEMETRY_CACHE = 256
const imageTelemetryCache = new Map<string, BackdropTelemetryGrid>()
resetOnUserContext(() => imageTelemetryCache.clear())
let scratchCanvas: HTMLCanvasElement | null = null
let scratchCtx: CanvasRenderingContext2D | null = null

function getScratchContext(width: number, height: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  if (!scratchCanvas || !scratchCtx) {
    scratchCanvas = document.createElement('canvas')
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true })
    if (!scratchCtx) {
      scratchCanvas = null
      return null
    }
  }
  if (scratchCanvas.width !== width) scratchCanvas.width = width
  if (scratchCanvas.height !== height) scratchCanvas.height = height
  return scratchCtx
}

function sampleCanvasTelemetry(
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void,
  aspect: number,
): BackdropTelemetryGrid | null {
  const width = 48
  const height = Math.max(1, Math.round(width * aspect))
  const ctx = getScratchContext(width, height)
  if (!ctx) return null
  try {
    ctx.clearRect(0, 0, width, height)
    draw(ctx, width, height)
    const pixels = ctx.getImageData(0, 0, width, height).data
    return measureTelemetryGrid(pixels, width, height, 4, 6)
  } catch {
    // 跨域图片会污染共享画布，丢弃旧画布，避免后续同源图片被连带判定为跨域
    scratchCanvas = null
    scratchCtx = null
    return null
  }
}

/** 格子映射到元素的边框盒（object-fit: cover 的裁切忽略不计） */
function measureBackdropImage(img: HTMLImageElement): BackdropTelemetryGrid | null {
  if (!img.complete || !img.naturalWidth) return null
  const key = img.currentSrc || img.src
  if (key) {
    const cached = imageTelemetryCache.get(key)
    if (cached) {
      imageTelemetryCache.delete(key)
      imageTelemetryCache.set(key, cached)
      return cached
    }
  }
  const measured = sampleCanvasTelemetry(
    (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
    img.naturalHeight / img.naturalWidth,
  )
  if (measured && key) {
    if (imageTelemetryCache.size >= MAX_IMAGE_TELEMETRY_CACHE) {
      const oldest = imageTelemetryCache.keys().next().value
      if (oldest !== undefined) imageTelemetryCache.delete(oldest)
    }
    imageTelemetryCache.set(key, measured)
  }
  return measured
}

/** 图片里的一块区域（原图像素），对应登记的框 */
export interface BackdropCrop {
  frame: RefObject<HTMLElement | null>
  area: { x: number; y: number; width: number; height: number }
}

/** 只统计框里露出的那一块：先把这块画到小画布上，格子再映射到框 */
function measureBackdropArea(img: HTMLImageElement, area: BackdropCrop['area']): BackdropTelemetryGrid | null {
  if (!img.complete || !img.naturalWidth) return null
  return sampleCanvasTelemetry(
    (ctx, w, h) => ctx.drawImage(img, area.x, area.y, area.width, area.height, 0, 0, w, h),
    area.height / area.width,
  )
}

/**
 * 图片载入后登记为背景，loadedSrc 为 null 表示尚未载入。
 * 统计跟着元素走，换图时重新登记；阅读页每页一个地址，按地址缓存会一直增长。
 * 图片只露出一块时（阅读器裁白边、拆半页）传 crop：登记外面的框，只统计露出的部分。
 */
export function useBackdropImage(img: RefObject<HTMLImageElement | null>, loadedSrc: string | null, crop?: BackdropCrop): void {
  const frame = crop?.frame
  const area = crop?.area
  const areaKey = area ? `${area.x},${area.y},${area.width},${area.height}` : ''
  useEffect(() => {
    const el = img.current
    if (!el || !loadedSrc) return
    const target = frame?.current
    if (area && target) return registerBackdrop(target, () => measureBackdropArea(el, area))
    return registerBackdrop(el, () => measureBackdropImage(el))
    // area 按数值比较：父组件每次渲染都会给出新的对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img, loadedSrc, frame, areaKey])
}
