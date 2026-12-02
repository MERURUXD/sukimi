import { ImageOff } from 'lucide-react'
import { useCallback, useRef, useState, type ImgHTMLAttributes } from 'react'
import { refreshAccessToken, tokenExpiring, tokenRecentlyApplied, useAuth, useAuthChecking } from '@/api/auth'
import { resetOnUserContext } from '@/api/userContext'
import { useBackdropImage } from '@/components/glass/backdrop'
import { onCoverVisibility } from '@/lib/coverVisibility'
import { CoverSkeleton } from './CoverSkeleton'

/**
 * 放在 .cv 里的封面图。服务端从来源取封面失败（比如来源网站连不上）时返回 500，
 * 这时显示占位图标而不是破图。
 *
 * 封面较大时加载要几秒：加载期间显示流光占位，载入后渐显，避免整块纯黑像坏图。
 * 已经在浏览器缓存里的封面直接显示，不播渐显：内存缓存里的第一帧就完整，磁盘缓存的按载入耗时判断。
 *
 * 重开页面时书库等页面在登录验证完成前就先显示，这时封面 Cookie 可能已过期：
 * 验证完成前只显示占位，不发图片请求。不能等 onError 才检查登录状态，
 * 因为未授权请求的错误可能晚于验证完成才送达，误把封面当成坏图。
 * 同样，令牌过期后（比如服务端停机很久又恢复）Cookie 也失效，先续期再重试一次。
 * 演示和验收页没有登录验证，状态一直是 checking，不能照此推迟。
 */
/** 挂载后这么快就载入的封面算缓存命中，直接显示不渐显 */
const CACHED_MS = 100
/** 本次会话已成功载入过的封面地址（LRU 上限 1000）：重挂载时免去骨架闪烁与超时渐显 */
const MAX_SEEN_COVERS = 1000
const seenCovers = new Set<string>()
resetOnUserContext(() => seenCovers.clear())

function rememberCover(src: string) {
  if (seenCovers.has(src)) seenCovers.delete(src)
  else if (seenCovers.size >= MAX_SEEN_COVERS) {
    const oldest = seenCovers.values().next().value
    if (oldest !== undefined) seenCovers.delete(oldest)
  }
  seenCovers.add(src)
}

export function CoverImg({ src, ...rest }: { src: string | null | undefined } & Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'>) {
  const [failed, setFailed] = useState<string | null>(null)
  const [deferred, setDeferred] = useState<string | null>(null)
  const checking = useAuthChecking()
  const [renewing, setRenewing] = useState(false)
  // 已载入的地址；只对在屏内等待后载入的封面渐显
  const [loaded, setLoaded] = useState<{ src: string; fade: boolean } | null>(null)
  const cancelVisibility = useRef<(() => void) | undefined>(undefined)
  const image = useRef<HTMLImageElement | null>(null)
  const mounted = useRef<{ src: string; at: number } | null>(null)
  useBackdropImage(image, src && loaded?.src === src ? src : null)

  const attach = useCallback((el: HTMLImageElement | null) => {
    image.current = el
    cancelVisibility.current?.()
    cancelVisibility.current = undefined
    const current = el?.getAttribute('src')
    mounted.current = current ? { src: current, at: performance.now() } : null
    if (current && el!.complete && el!.naturalWidth > 0) {
      rememberCover(current)
      setLoaded((l) => (l?.src === current ? l : { src: current, fade: false }))
    }
  }, [])

  if (!src || failed === src) {
    return (
      <span className="absolute inset-0 grid place-items-center text-faint" aria-hidden>
        <ImageOff className="size-1/4 max-w-8" strokeWidth={1.5} />
      </span>
    )
  }
  if (checking || renewing) return <CoverSkeleton />
  const retry = deferred === src
  const seen = !retry && seenCovers.has(src)
  const ready = loaded?.src === src || seen
  return (
    <>
      {!ready && <CoverSkeleton />}
      <img
        // 重试时换一个元素重新请求
        key={retry ? 'retry' : 'first'}
        ref={attach}
        src={src}
        alt=""
        // 会话内已看过的封面走浏览器默认解码，返回书库动画首帧不跳过绘制
        decoding={seen ? 'auto' : 'async'}
        draggable={false}
        data-cover={ready ? (loaded?.src === src && loaded.fade ? 'fade' : 'done') : 'loading'}
        onLoad={(e) => {
          rememberCover(src)
          if (loaded?.src === src) return
          cancelVisibility.current?.()
          // 本次会话已载入过、或挂载后很快从磁盘缓存解码的封面直接显示，不补 0.4s 渐显
          if (seen || (mounted.current?.src === src && performance.now() - mounted.current.at < CACHED_MS)) {
            setLoaded({ src, fade: false })
            return
          }
          const image = e.currentTarget
          cancelVisibility.current = onCoverVisibility(image, (fade) => {
            if (!image.isConnected || image.getAttribute('src') !== src) return
            setLoaded((l) => (l?.src === src ? l : { src, fade }))
          })
        }}
        onError={() => {
          seenCovers.delete(src)
          const { status } = useAuth.getState()
          if (retry) return setFailed(src)
          if (status === 'signedIn' && tokenRecentlyApplied()) {
            setDeferred(src)
            return
          }
          if (status === 'signedIn' && tokenExpiring()) {
            setDeferred(src)
            setRenewing(true)
            void refreshAccessToken()
              .catch(() => {})
              .finally(() => setRenewing(false))
            return
          }
          setFailed(src)
        }}
        {...rest}
      />
    </>
  )
}
