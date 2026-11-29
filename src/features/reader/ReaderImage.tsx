import { ImageOff, LoaderCircle, RotateCw } from 'lucide-react'
import { useRef, useState, type CSSProperties } from 'react'
import { useBackdropImage } from '@/components/glass/backdrop'
import { Glass } from '@/components/glass/Glass'
import { cn } from '@/lib/cn'
import { pageUrl, retryOriginal } from './pageImage'
import type { Area } from './pageTools'
import { useEnhance } from './useEnhance'
import { t } from '@/i18n'

/** 把整张原图摆在框后面，让 area 那一块正好填满框 */
const placement = (a: Area): CSSProperties => ({
  left: `${(-a.x / a.width) * 100}%`,
  top: `${(-a.y / a.height) * 100}%`,
  width: `${(a.sourceWidth / a.width) * 100}%`,
  height: `${(a.sourceHeight / a.height) * 100}%`,
})

/**
 * 页面图片。裁白边、拆半页时 area 是要显示的那一块：外面套一个按区域定尺寸、裁掉多余部分的框，图片本身不动。
 * 不裁时框是 display: contents，不占排版；两种情况 DOM 结构相同，从整页换成裁剪后不会重建图片、不会重新请求。
 * 重试先请求原图（加参数绕开失败记录），成功后再换上；之后重新挂载也沿用那次的地址。
 */
export function ReaderImage({
  page,
  url,
  area,
  className,
  style,
  frameClassName = className,
  frameStyle = style,
  fallback,
  marks,
  loading,
  holdSpace,
  enhance,
  onLoad,
}: {
  page: number
  url: string
  /** 要显示的区域；整页显示为 null / undefined */
  area?: Area | null
  /** 整页显示时给图片的类名和样式 */
  className: string
  style?: CSSProperties
  /** 显示一部分时给框的类名和样式；省略则沿用 className / style */
  frameClassName?: string
  frameStyle?: CSSProperties
  /** 失败提示占的位置（图片自己的尺寸靠内容撑开，没了图要另给） */
  fallback?: CSSProperties
  /** 给外层定位用的 data-* 标记，图片和失败提示都要带 */
  marks?: Record<string, string | number | undefined>
  loading?: 'eager' | 'lazy'
  /** 没加载完时按 fallback 的尺寸占住位置并显示加载提示：双页并排时，另一页不会因为宽度为 0 被挤到中间 */
  holdSpace?: boolean
  /** 画质增强：显示得比原图大时，在框里叠一块增强后的画布。整页也要以 area 给出，才有框可叠 */
  enhance?: boolean
  onLoad?: (e: React.SyntheticEvent<HTMLImageElement>) => void
}) {
  const [failed, setFailed] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const image = useRef<HTMLImageElement | null>(null)
  const frame = useRef<HTMLDivElement | null>(null)
  const layer = useRef<HTMLCanvasElement | null>(null)
  const src = pageUrl(url)
  const ready = loaded && !failed ? src : null
  const enhanced = !!enhance && !!area && !!ready
  useBackdropImage(image, ready, area ? { frame, area } : undefined)
  useEnhance(layer, image, area, enhanced ? `${src}#${attempt}` : null)

  const retry = () => {
    if (retrying) return
    setRetrying(true)
    void retryOriginal(url).then((ok) => {
      if (ok) {
        setAttempt((n) => n + 1)
        setLoaded(false)
        setFailed(false)
      }
      setRetrying(false)
    })
  }

  if (failed) {
    return (
      <div
        {...marks}
        role="group"
        aria-label={retrying ? t('reader.image.loadingAria', { n: page + 1 }) : t('reader.image.failed', { n: page + 1 })}
        className="flex max-w-full min-w-[min(100%,260px)] flex-none flex-col items-center justify-center gap-3 bg-white/[0.04] text-sm text-white/70 select-none"
        style={fallback}
      >
        {retrying ? <LoaderCircle className="size-7 animate-spin" strokeWidth={1.6} /> : <ImageOff className="size-7" strokeWidth={1.6} />}
        <span>{retrying ? t('reader.image.loading', { n: page + 1 }) : t('reader.image.failed', { n: page + 1 })}</span>
        {!retrying && (
          // 阅读区的点击和拖动都挂在外层：按钮自己吃掉点击，免得顺带翻页或切换工具栏
          <Glass as="button" type="button" className="gbtn rounded-full" onClick={(e) => { e.stopPropagation(); retry() }}>
            <RotateCw className="size-4" strokeWidth={2} />
            {t('reader.image.reload')}
          </Glass>
        )}
      </div>
    )
  }
  // 显示一部分时框自己有尺寸，不需要加载占位
  const waiting = holdSpace && !loaded && !area
  return (
    <>
      {waiting && (
        <div
          role="status"
          aria-label={t('reader.image.loadingAria', { n: page + 1 })}
          className="flex max-w-full flex-none items-center justify-center text-white/60 select-none"
          style={fallback}
        >
          <LoaderCircle className="size-7 animate-spin" strokeWidth={1.6} />
        </div>
      )}
      <div
        ref={frame}
        {...(area ? marks : undefined)}
        className={area ? cn(frameClassName, 'relative overflow-hidden') : 'contents'}
        style={area ? frameStyle : undefined}
      >
        <img
          {...(area ? undefined : marks)}
          key={attempt}
          // 缓存里已有的图挂载时就绪，不闪占位
          ref={(el) => {
            image.current = el
            if (el?.complete && el.naturalWidth) setLoaded(true)
          }}
          src={src}
          alt={t('reader.image.alt', { n: page + 1 })}
          loading={loading}
          decoding="async"
          draggable={false}
          onLoad={(e) => {
            setLoaded(true)
            onLoad?.(e)
          }}
          onError={() => setFailed(true)}
          // 加载中的图留在文档里继续请求，但不占位、不可见，由上面的占位顶着
          className={area ? 'absolute max-h-none max-w-none' : cn(className, waiting && 'pointer-events-none invisible absolute')}
          style={area ? placement(area) : style}
        />
        {/* 盖在原图上，不接收指针：长按、右键保存的仍是原图 */}
        {enhanced && <canvas ref={layer} aria-hidden className="pointer-events-none absolute inset-0 size-full" />}
      </div>
    </>
  )
}
