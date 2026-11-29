import { useSyncExternalStore } from 'react'
import { acquireImage, forgetAllImages } from './imageLoad'
import { forgetAllWarm, forgetWarm, pixelSizeOf, rememberAspect } from './pageCache'
import { forgetAllDecoded, forgetDecoded } from './pageDecode'
import { FULL, areaOf, bust, contentBox, halfBox, type Area, type Box, type Half } from './pageTools'

/**
 * 裁白边、拆半页只决定显示原图的哪一块，不改像素：阅读器把原图放进按这块区域定尺寸的框里，
 * 框外的部分裁掉（ReaderImage）。这里负责检测白边并给出区域；原图的下载和解码与不裁时共用。
 * 页面图片与前端同源（Cookie 鉴权），画布读像素不受跨域限制；读不了时不裁。
 */
export interface Variant {
  crop: boolean
  /** 拆分宽页时显示哪一半；不拆为 undefined */
  half?: Half
  rtl: boolean
  /** 整页也放进框里显示：画质增强的画布要叠在框里 */
  frame?: boolean
}

/** 检测白边时先缩到这么宽，几毫秒就能扫完 */
const SAMPLE = 200

export { bust } from './pageTools'

/** 白边检测结果；null 表示没有可裁的边或读不了像素，按整页显示 */
const boxes = new Map<string, Box | null>()
const running = new Set<string>()
/** 重试成功用的是第几次的地址。之后重新挂载的图片沿用它，不再请求可能留着失败记录的原地址 */
const attempts = new Map<string, number>()
/** 重新加载后递增。晚到的旧检测不能把刚清掉的结果写回去 */
const urlGen = new Map<string, number>()
/** 离开阅读器后递增，作废还在路上的检测 */
let epoch = 0
let version = 0
const listeners = new Set<() => void>()
const notify = () => {
  version++
  for (const l of listeners) l()
}

const genOf = (url: string) => urlGen.get(url) ?? 0

function detect(img: HTMLImageElement): Box | null {
  const w = img.naturalWidth
  const h = img.naturalHeight
  if (!w || !h) return null
  const sw = Math.min(SAMPLE, w)
  const sh = Math.max(1, Math.round((h / w) * sw))
  const canvas = document.createElement('canvas')
  canvas.width = sw
  canvas.height = sh
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(img, 0, 0, sw, sh)
  try {
    return contentBox(ctx.getImageData(0, 0, sw, sh).data, sw, sh)
  } catch {
    // 画布被跨域图片污染：不裁
    return null
  }
}

/** 先等异步解码再取样，画布读像素时不会在主线程上同步解码整页 */
async function inspect(url: string, img: HTMLImageElement): Promise<Box | null> {
  await img.decode().catch(() => {})
  if (!img.naturalWidth) return null
  rememberAspect(url, img)
  return detect(img)
}

function start(url: string, img: HTMLImageElement) {
  const gen = genOf(url)
  const at = epoch
  running.add(url)
  void inspect(url, img)
    .catch(() => null)
    .then((box) => {
      // 离开阅读器或重新加载之后才回来的结果作废；新一轮的登记不动
      if (at !== epoch || genOf(url) !== gen) return
      running.delete(url)
      boxes.set(url, box)
      notify()
    })
}

/**
 * 重新加载一页：忘掉它失败的原图、检测结果和预加载记录。
 * fresh 是刚刚重新请求成功的原图，直接用它检测白边。
 */
export function reloadPage(url: string, fresh?: HTMLImageElement) {
  forgetWarm(url)
  forgetDecoded(url)
  urlGen.set(url, genOf(url) + 1)
  boxes.delete(url)
  running.delete(url)
  if (fresh?.naturalWidth) start(url, fresh)
  notify()
}

/**
 * 离开阅读器：放掉解码好的原图、预解码位图和检测结果，不让它们在书库、首页里继续占内存。
 * 换话不走这里，前后话的预取仍可复用。
 */
export function releaseReaderImages() {
  epoch++
  boxes.clear()
  running.clear()
  attempts.clear()
  urlGen.clear()
  forgetAllWarm()
  forgetAllDecoded()
  forgetAllImages()
}

/**
 * 失败后的重试重新请求原图（加参数绕开浏览器的失败记录），成功后清掉旧的检测结果并用新图重新检测。
 */
export function retryOriginal(url: string) {
  const attempt = (attempts.get(url) ?? 0) + 1
  const probe = new Image()
  probe.decoding = 'async'
  return new Promise<boolean>((resolve) => {
    probe.onload = () => {
      attempts.set(url, attempt)
      reloadPage(url, probe)
      resolve(true)
    }
    probe.onerror = () => resolve(false)
    probe.src = bust(url, attempt)
  })
}

/** 图片实际请求的地址：重试成功过就用那次的地址 */
export const pageUrl = (url: string) => bust(url, attempts.get(url) ?? 0)

/** 开始检测这一页的白边；不裁边时什么都不做 */
export function requestPage(url: string, v: Variant) {
  if (!v.crop || boxes.has(url) || running.has(url)) return
  start(url, acquireImage(url))
}

/**
 * 要显示的区域。null：整页显示；undefined：还定不下来，由调用方占位。
 * 只裁白边的页检测完之前先整页显示；拆半页要等区域确定（先显示整张再换成半张会闪）。
 * start = false：离当前页还远，只看有没有现成结果，不开始检测。
 */
export function pageArea(url: string, v: Variant, start = true): Area | null | undefined {
  if (!v.crop && v.half === undefined && !v.frame) return null
  let box: Box = FULL
  if (v.crop) {
    if (!boxes.has(url)) {
      if (start) requestPage(url, v)
      return v.half === undefined ? null : undefined
    }
    box = boxes.get(url) ?? FULL
  }
  if (v.half !== undefined) box = halfBox(box, v.half, v.rtl)
  if (box === FULL && !v.frame) return null
  const size = pixelSizeOf(url)
  // 拆半页要先知道原图尺寸才能定框；只裁白边时检测已经记下了尺寸；整页进框在加载完之前先按原图显示
  if (!size) return v.half === undefined ? null : undefined
  return areaOf(box, size.width, size.height)
}

/** 首屏要等最终区域确定；不裁不拆、检测失败时原图就是最终结果。 */
export const pageReady = (url: string, v: Variant) => (!v.crop || boxes.has(url)) && (v.half === undefined || pageArea(url, v, false) !== undefined)

export function usePageImages() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => version,
  )
}
