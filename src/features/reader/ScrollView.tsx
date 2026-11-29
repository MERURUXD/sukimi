import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/cn'
import { aspectOf, pixelWidthOf, rememberAspect } from './pageCache'
import { ReaderImage } from './ReaderImage'
import { aroundSlot, padRange, slotsInView } from './scrollWindow'
import { halfAspect, type Area, type Half } from './pageTools'
import { bestBandHit, scrollBandRootMargin } from './scrollBand'
import type { ReaderSettings } from './settings'
import { t } from '@/i18n'

/** 图片处理会改动占位高度，程序跳页的目标要继续对齐，直到用户主动滚动。 */
function alignJump(root: HTMLDivElement | null, target: number | null) {
  if (!root || target === null) return
  const slot = root.querySelector<HTMLElement>(`[data-i="${target}"]`)
  if (!slot) return
  const delta = slot.getBoundingClientRect().top - root.getBoundingClientRect().top
  if (Math.abs(delta) > 0.5) root.scrollTop += delta
}

/**
 * 纵向连续 / Webtoon：页面竖排滚动。
 * 当前页 = 穿过视口顶部一条窄带的页面。短页顶对齐后仍算在这一页。
 * 每一页都留着占位高度，Chrome 的滚动锚定才抵消得了加载后的高度变化；
 * 图片只挂视口上下各一屏、再加预加载的那几页，视口外不解码。
 * 拆分宽页时一页显示成上下两张（先读的一半在上），两张都标着同一个页码。
 */
export function ScrollView({
  pages,
  area,
  splits,
  startPage,
  settings,
  onPage,
  onAspect,
  onCenter,
  onScroll,
  onScrolling,
  onInteract,
  jumpTarget,
  footer,
  scrollerRef,
}: {
  pages: string[]
  /** 裁边 / 拆半后要显示的区域；null 为整页，拆半页还定不下来时为 undefined */
  area: (i: number, half?: Half) => Area | null | undefined
  /** 这一页要不要拆成两半 */
  splits: (i: number) => boolean
  /** 记下一页的宽高比后通知外层，宽页才能重新判定要不要拆 */
  onAspect: () => void
  startPage: number
  settings: ReaderSettings
  /** 穿过顶部观察带的页；拆成两半的页同时给出是哪一半 */
  onPage: (i: number, half?: Half) => void
  onCenter: () => void
  /** 点击分区翻屏：1 向下、-1 向上 */
  onScroll: (d: 1 | -1) => void
  onScrolling: (v: boolean) => void
  /** 用户自己滚动或点按：跳页时先压住的页码可以交给观察器 */
  onInteract?: () => void
  /** 程序跳页时固定物理落点；用户滚动后由外层解除。 */
  jumpTarget: React.RefObject<number | null>
  footer: ReactNode
  scrollerRef: React.RefObject<HTMLDivElement | null>
}) {
  const onPageRef = useRef(onPage)
  onPageRef.current = onPage
  const webtoon = settings.mode === 'webtoon'
  const entries = pages.flatMap((url, i) => (splits(i) ? ([0, 1] as const).map((h) => ({ url, i, half: h as Half | undefined })) : [{ url, i, half: undefined }]))
  // 哪些页拆成了两半、哪半还在占位：变了 DOM 元素就换了，要重新登记当前页的观察对象
  const layout = entries.map((e) => `${e.i}${e.half ?? ''}${area(e.i, e.half) === undefined ? '?' : ''}`).join(',')
  const countRef = useRef(entries.length)
  countRef.current = entries.length
  const startSlot = Math.max(0, entries.findIndex((e) => e.i === startPage))
  const [range, setRange] = useState(() => aroundSlot(startSlot, entries.length, settings.preload + 1))
  // 画质增强只给视口上下各一屏内的页：预加载的页再多开几张整屏画布太占内存
  const [near, setNear] = useState(() => aroundSlot(startSlot, entries.length, 1))

  useLayoutEffect(() => {
    jumpTarget.current = startPage
    scrollerRef.current?.querySelector(`[data-i="${startPage}"]`)?.scrollIntoView({ block: 'start' })
    scrollerRef.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useLayoutEffect(() => {
    alignJump(scrollerRef.current, jumpTarget.current)
  })

  // 按滚动位置决定哪些槽位挂图片。占位节点一直都在，总高度不变。
  useLayoutEffect(() => {
    const root = scrollerRef.current
    if (!root) return
    let frame = 0
    const measure = () => {
      frame = 0
      alignJump(root, jumpTarget.current)
      const nodes = root.querySelectorAll<HTMLElement>('[data-slot]')
      if (nodes.length !== countRef.current || !root.clientHeight) return
      const rootTop = root.getBoundingClientRect().top
      const scrollTop = root.scrollTop
      const boxes = [...nodes].map((el) => {
        const r = el.getBoundingClientRect()
        const top = scrollTop + r.top - rootTop
        return { top, bottom: top + r.height }
      })
      const hit = slotsInView(boxes, scrollTop, root.clientHeight, root.clientHeight)
      if (!hit) return
      const next = padRange(hit, settings.preload, boxes.length)
      setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next))
      setNear((prev) => (prev.start === hit.start && prev.end === hit.end ? prev : hit))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    root.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    ro.observe(root)
    const column = root.firstElementChild
    if (column) ro.observe(column)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      root.removeEventListener('scroll', schedule)
      ro.disconnect()
    }
  }, [layout, scrollerRef, jumpTarget, settings.preload, settings.fit, settings.mode])

  useEffect(() => {
    const root = scrollerRef.current
    if (!root) return
    const hits = new Map<Element, { index: number; overlap: number; half?: Half }>()
    const emit = () => {
      const best = bestBandHit([...hits.values()])
      if (best) onPageRef.current(best.index, best.half)
    }
    const io = new IntersectionObserver(
      (observed) => {
        for (const e of observed) {
          const el = e.target as HTMLElement
          if (!e.isIntersecting || e.intersectionRect.height <= 0) {
            hits.delete(el)
            continue
          }
          const { i, half } = el.dataset
          hits.set(el, {
            index: Number(i),
            overlap: e.intersectionRect.height,
            half: half === undefined || half === '' ? undefined : (Number(half) as Half),
          })
        }
        emit()
      },
      { root, rootMargin: scrollBandRootMargin() },
    )
    root.querySelectorAll('[data-i]').forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [pages, scrollerRef, layout])

  // 滚动中通知外层（工具栏的折射临时退回毛玻璃）
  useEffect(() => {
    const root = scrollerRef.current
    if (!root) return
    let t: ReturnType<typeof setTimeout>
    const onScroll = () => {
      onScrolling(true)
      clearTimeout(t)
      t = setTimeout(() => onScrolling(false), 180)
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      clearTimeout(t)
      root.removeEventListener('scroll', onScroll)
    }
  }, [scrollerRef, onScrolling])

  const width = {
    screen: 'min(100%, 760px)',
    height: 'min(100%, 760px)',
    width: '100%',
    original: undefined,
  }[settings.fit]

  return (
    <div
      ref={scrollerRef}
      tabIndex={-1}
      onPointerDown={() => onInteract?.()}
      onWheel={() => onInteract?.()}
      onKeyDown={(e) => {
        // 这些按键使用浏览器原生滚动，不能继续把画面钉在上一次跳页的位置。
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) onInteract?.()
      }}
      onClick={(e) => {
        const zones = settings.tapZones === 'auto' ? 'tb' : settings.tapZones
        const pos = zones === 'lr' ? e.clientX / window.innerWidth : e.clientY / window.innerHeight
        if (zones === 'off' || (pos >= 0.3 && pos <= 0.7)) onCenter()
        else onScroll(pos < 0.3 ? -1 : 1)
      }}
      // 长按图片不弹「保存图片」菜单（鼠标右键照常）；滚到头不触发下拉刷新
      onContextMenu={(e) => (e.nativeEvent as PointerEvent).pointerType === 'touch' && e.preventDefault()}
      className="absolute inset-0 overflow-y-auto overscroll-none outline-none [overflow-anchor:auto] [-webkit-touch-callout:none]"
    >
      <div className={cn('mx-auto flex flex-col items-center', webtoon ? 'gap-0' : 'gap-4 py-4')}>
        {entries.map(({ url, i, half }, index) => {
          const shown = area(i, half)
          const known = aspectOf(url)
          // 区域定下来就按它的比例；整页按原图比例；拆半页还在等时先按估计值占位
          const ratio = shown ? shown.width / shown.height : shown === null ? (known ?? 'auto 0.7') : `auto ${halfAspect(known) ?? 0.7}`
          const original = pixelWidthOf(url)
          const natural = shown?.width ?? (original ? Math.round(half === undefined ? original : original / 2) : undefined)
          const boxWidth = width ?? natural ?? '100%'
          const box = { width: boxWidth, maxWidth: '100%', aspectRatio: ratio } as const
          const key = `${url}#${half ?? ''}`
          const inWindow = index >= range.start && index <= range.end
          return (
            <div key={key} data-i={i} data-half={half} data-slot={index} className="block max-w-full" style={{ width: boxWidth, maxWidth: '100%' }}>
              {inWindow && shown !== undefined ? (
                <ReaderImage
                  page={i}
                  url={url}
                  area={shown}
                  loading="eager"
                  enhance={settings.enhance && index >= near.start && index <= near.end}
                  onLoad={(e) => {
                    rememberAspect(url, e.currentTarget)
                    onAspect()
                  }}
                  className="reader-page block h-auto w-full max-w-full select-none"
                  style={box}
                  fallback={{ ...box, minHeight: 240 }}
                />
              ) : (
                <div
                  aria-hidden={shown !== undefined ? true : undefined}
                  aria-label={shown !== undefined ? undefined : t('reader.image.processing', { n: i + 1 })}
                  className="block w-full"
                  style={box}
                />
              )}
            </div>
          )
        })}
        {footer}
      </div>
    </div>
  )
}
