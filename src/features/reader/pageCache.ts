import type { ApolloClient } from '@apollo/client'
import { forgetImage, acquireImage } from './imageLoad'
import { FetchChapterPages } from './queries'
import { bust } from './pageTools'

/** 各章节的页面地址，切话、预取下一话时复用 */
const clients = new WeakMap<ApolloClient, Map<number, Promise<string[]>>>()
let revision = Date.now()

export function loadPages(client: ApolloClient, chapterId: number, reload = false) {
  let pageLists = clients.get(client)
  if (!pageLists) clients.set(client, pageLists = new Map())
  if (reload) pageLists.delete(chapterId)
  let p = pageLists.get(chapterId)
  if (!p) {
    p = client
      .mutate({ mutation: FetchChapterPages, variables: { chapterId } })
      .then((r) => {
        const urls = r.data?.fetchChapterPages?.pages ?? []
        const version = reload ? ++revision : 0
        return urls.map((url) => bust(url, version))
      })
    p.catch(() => {
      if (pageLists.get(chapterId) === p) pageLists.delete(chapterId)
    })
    pageLists.set(chapterId, p)
  }
  return p
}

/** 每张图的宽高比（宽 / 高），双页拼版用；原图像素尺寸给纵向占位和裁边、拆页的显示区域用 */
const aspects = new Map<string, number>()
const sizes = new Map<string, { width: number; height: number }>()
const warmed = new Set<string>()

export const aspectOf = (url: string) => aspects.get(url)
export const pixelSizeOf = (url: string) => sizes.get(url)
export const pixelWidthOf = (url: string) => sizes.get(url)?.width

export function rememberAspect(url: string, img: HTMLImageElement) {
  if (img.naturalWidth && img.naturalHeight) {
    aspects.set(url, img.naturalWidth / img.naturalHeight)
    sizes.set(url, { width: img.naturalWidth, height: img.naturalHeight })
  }
}

/** 重新加载一页前忘掉预加载的结果，下次预加载重新请求 */
export function forgetWarm(url: string) {
  warmed.delete(url)
  forgetImage(url)
}

/** 离开阅读器时清空：预加载记录指向的图片已被丢掉，留着会让下次进来不再预加载 */
export function forgetAllWarm() {
  warmed.clear()
  aspects.clear()
  sizes.clear()
}

/** 预加载图片（同源 Cookie 鉴权）。同一地址和裁边、预解码共用一张图。宽高比只通知一次，避免阅读页的预取效果来回触发。 */
export function warm(url: string, onAspect?: () => void) {
  if (warmed.has(url)) return
  warmed.add(url)
  const img = acquireImage(url)
  const apply = () => {
    rememberAspect(url, img)
    onAspect?.()
  }
  if (img.complete) {
    if (img.naturalWidth) apply()
    return
  }
  img.addEventListener('load', apply, { once: true })
}
