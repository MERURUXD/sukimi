/*
 * 静态玻璃交给 @sessile/dom 的 GlassSurfaceController 绘制，和弹出层的形变走同一条管线
 * （同一张 Snell 位移图、同一套模糊 / 提亮 / 可读性滤镜、同一个边缘高光渲染器）。
 *
 * - backdropTarget: 'container'：采样滤镜和底色直接写在宿主自身。宿主经常自己做透明度动画，
 *   子层的 backdrop-filter 会把这样的宿主当成 backdrop 根而采不到页面。
 * - 边缘叠加层画细线与高光，只比宿主盒外扩外描边的宽度（外描边在形状外侧，宿主带 data-sessile 时
 *   CSS 不再画它），基本不撑大滚动溢出；外投影仍由 CSS 画。
 * - 叠加层共用一个页面级 WebGL2 上下文（context: 'shared'），一页几十块玻璃不会超出浏览器的
 *   上下文上限，形变层也走这一个，静态与形变的边缘出自同一个着色器。
 * - 宿主不能是滚动容器：叠加层是宿主的子节点，会被裁到内边距盒并跟着内容滚走。需要滚动时在
 *   玻璃里面另放一层滚动容器。
 * - 材质从宿主静息时的 CSS（底色、描边、内发光、--g-veil）读出，className 上的覆盖照样生效。
 *   每块玻璃最近一次绘制的输入登记在 getRestingSurface 里，形变层直接拿它当落点，收尾交接时不会跳变。
 */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react'
import {
  parseCssFilterOptics,
  tryParseCssRgba,
  type BackdropVeilOptics,
  type OpticalMaterial,
  type ThemeMode,
} from '@sessile/core'
import type { LegibilityParams } from '@sessile/core/legibility'
import { createGlassOverlayRenderer } from '@sessile/core/overlay'
import {
  GlassSurfaceController,
  buildMaterialFromCssSurface,
  readElementGlassSurface,
  resolveElementTheme,
  type GlassLegibilityOptions,
  type GlassSurfaceFrame,
  type RefractFilterConfig,
  type SurfaceRenderMode,
} from '@sessile/dom'
import { createGlassLegibility } from '@sessile/dom/legibility'

export const SURFACE_ATTR = 'data-sessile'

/**
 * 在宿主显示静息 CSS 外观的状态下执行 read：摘掉 Sessile 与形变标记、内联底色和采样滤镜，
 * 同时关掉过渡，读到的是目标值而不是过渡中间值。
 */
export function readRestingStyles<T>(el: HTMLElement, read: () => T): T {
  const style = el.style
  const saved = {
    background: style.background,
    backdropFilter: style.backdropFilter,
    webkit: style.getPropertyValue('-webkit-backdrop-filter'),
    transition: style.transition,
  }
  const attrs = [SURFACE_ATTR, 'data-morphing'].filter((a) => el.hasAttribute(a)).map((a) => [a, el.getAttribute(a)!] as const)
  // 挂载首帧宿主尚未写入 data-sessile 与内联采样滤镜，直接读取即可，避免无谓的样式失效与重算
  if (attrs.length === 0 && !saved.background && !saved.backdropFilter && !saved.webkit) {
    return read()
  }
  style.transition = 'none'
  for (const [a] of attrs) el.removeAttribute(a)
  style.background = ''
  style.backdropFilter = ''
  style.removeProperty('-webkit-backdrop-filter')
  try {
    return read()
  } finally {
    for (const [a, v] of attrs) el.setAttribute(a, v)
    style.background = saved.background
    style.backdropFilter = saved.backdropFilter
    if (saved.webkit) style.setProperty('-webkit-backdrop-filter', saved.webkit)
    style.transition = saved.transition
  }
}

export type DropShadow = Pick<OpticalMaterial, 'shadowBlur' | 'shadowOffsetY' | 'shadowAlpha'>

export interface RestingGlass {
  /** 叠加层材质；外投影由 CSS 画在宿主盒外，这里 shadowAlpha 为 0 */
  material: OpticalMaterial
  /** 同一次读取得到的 CSS 外投影。形变期间宿主的 box-shadow 被关掉，由形变叠加层按它来画 */
  shadow: DropShadow
  theme: ThemeMode
  /** 折射档的提亮 / 压暗（--g-veil），作用在模糊和饱和之后 */
  veilOptics?: BackdropVeilOptics
  /** 宿主文字颜色，0–1 的 sRGB */
  foreground: [number, number, number]
}

/** 文字颜色认不出时（Sessile 只换算 sRGB 与 OKLab 系），按主题取常规前景，至少极性不会反 */
function resolveForeground(value: string, theme: ThemeMode): [number, number, number] {
  const rgba = tryParseCssRgba(value)
  if (rgba) return [rgba[0], rgba[1], rgba[2]]
  return theme === 'dark' ? [1, 1, 1] : [0, 0, 0]
}

/** 读宿主静息时的玻璃材质；blur / saturate 取自玻璃调参（CSS 里只有毛玻璃档的默认值） */
export function readRestingGlass(el: HTMLElement, o: { blur: number | null; saturate: number | null; tone: boolean }): RestingGlass {
  return readRestingStyles(el, () => {
    const measured = readElementGlassSurface(el, { temporarilyClearAttribute: null })
    const cs = getComputedStyle(el)
    const veil = o.tone ? cs.getPropertyValue('--g-veil').trim() : ''
    const theme = resolveElementTheme(el)
    const material = buildMaterialFromCssSurface(measured, { theme })
    if (o.blur !== null) material.blur = o.blur
    if (o.saturate !== null) material.saturation = o.saturate
    const shadow: DropShadow = { shadowBlur: material.shadowBlur, shadowOffsetY: material.shadowOffsetY, shadowAlpha: material.shadowAlpha }
    // 外投影由 CSS 画在宿主盒外，叠加层只负责形状内部
    material.shadowAlpha = 0
    return {
      material,
      shadow,
      theme,
      veilOptics: veil ? parseCssFilterOptics(veil) : undefined,
      foreground: resolveForeground(cs.color, theme),
    }
  })
}

/*
 * 主题可以由任意祖先的 data-theme 局部改写（阅读器按自己的背景另设主题），
 * 统一观察一次，变化时让所有玻璃重读材质。
 */
let styleEpoch = 0
const epochListeners = new Set<() => void>()
let epochObserver: MutationObserver | null = null

function subscribeStyleEpoch(listener: () => void): () => void {
  epochListeners.add(listener)
  if (!epochObserver && typeof MutationObserver !== 'undefined') {
    epochObserver = new MutationObserver(() => {
      styleEpoch += 1
      for (const fn of epochListeners) fn()
    })
    epochObserver.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-theme', 'data-glass-preset', 'data-glass'],
    })
  }
  return () => {
    epochListeners.delete(listener)
    if (epochListeners.size === 0) {
      epochObserver?.disconnect()
      epochObserver = null
    }
  }
}

const getStyleEpoch = () => styleEpoch

export interface GlassSurfaceOptions {
  enabled: boolean
  /** 透镜折射（Chromium）；false 时退回同一材质的毛玻璃 */
  refract: boolean
  /** 折射档的底色与提亮；关掉透镜时也保留 */
  tone: boolean
  blur: number | null
  saturate: number | null
  refraction: Partial<RefractFilterConfig>
  /** 可读性目标（不含前景色，前景取宿主的文字颜色）；null 关闭 */
  legibility: Omit<GlassLegibilityOptions, 'foreground'> | null
  /** 其他会改变 CSS 外观的输入（预设、dense、className、底色浓度） */
  styleKey: string
}

/**
 * 静态玻璃最近一次绘制所用的输入。形变层直接拿它当落点（材质、折射配置、模式与可读性），
 * 不再另读 CSS 或另算参数，交接时两边是同一份数据。
 */
export interface RestingSurface {
  glass: RestingGlass
  refraction: Partial<RefractFilterConfig>
  mode: SurfaceRenderMode
  /** 控制器当前解析出的可读性响应（活对象，随它提交更新）；未开启自适应底色时为 null */
  legibility: Readonly<LegibilityParams> | null
}

interface SurfaceRecord {
  controller: GlassSurfaceController
  glass: RestingGlass | null
  refraction: Partial<RefractFilterConfig>
}

const surfaces = new WeakMap<Element, SurfaceRecord>()

/** 宿主上绘制过的静态玻璃；从未绘制（一直隐藏）或未启用（纯色档、flat）时为 null */
export function getRestingSurface(el: Element | null | undefined): RestingSurface | null {
  const record = el ? surfaces.get(el) : undefined
  if (!record?.glass) return null
  return {
    glass: record.glass,
    refraction: record.refraction,
    mode: record.controller.getMode(),
    legibility: record.controller.getLegibilityParams(),
  }
}

/** 静态玻璃的一帧：单个圆角矩形，styleMix 1（毛玻璃档的柔和内发光），采样盒就是宿主边框盒 */
export function restingSurfaceFrame(
  glass: RestingGlass,
  box: { x: number; y: number; width: number; height: number },
  radius: number,
  refraction: Partial<RefractFilterConfig>,
): GlassSurfaceFrame {
  return {
    field: {
      primitives: [{ id: 'glass', center: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, size: { width: box.width, height: box.height }, radius }],
      blendK: 0,
      styleMix: 1,
    },
    // 外描边画在形状外侧，叠加层外扩它的宽度再加 1px 抗锯齿，否则会被裁掉，形变收尾时这条线会消失
    bounds: outset(box, Math.ceil(glass.material.hairlineWidth + 1)),
    refractBounds: box,
    material: glass.material,
    theme: glass.theme,
    veilOptics: glass.veilOptics,
    refraction,
  }
}

/**
 * 不取整的边框盒尺寸。offsetWidth / clientLeft 会取整，而静态玻璃和形变层的几何都按小数画，
 * 两边一个取整一个不取整，形变收尾交接时边缘差半个像素。全局 box-sizing: border-box，
 * 计算出的 width / height 就是边框盒。
 */
export function borderBoxSize(el: HTMLElement, cs: CSSStyleDeclaration = getComputedStyle(el)): { width: number; height: number } {
  return { width: parseFloat(cs.width) || el.offsetWidth, height: parseFloat(cs.height) || el.offsetHeight }
}

function isScrollContainer(cs: CSSStyleDeclaration): boolean {
  const scrolls = (v: string) => v === 'auto' || v === 'scroll'
  return scrolls(cs.overflowX) || scrolls(cs.overflowY)
}

function outset(box: { x: number; y: number; width: number; height: number }, px: number) {
  return { x: box.x - px, y: box.y - px, width: box.width + 2 * px, height: box.height + 2 * px }
}

function refractionKeyOf(r: Partial<RefractFilterConfig>): string {
  return `${r.bezel ?? ''}|${r.strength ?? ''}|${r.dispersion ?? ''}|${r.abbeNumber ?? ''}|${r.rimReflection ?? ''}|${r.rimReflectionSource ?? ''}|${r.scaleMultiplier ?? ''}|${r.profile ?? ''}|${r.ior ?? ''}|${r.caustics ?? ''}`
}

function legibilityKeyOf(l: GlassSurfaceOptions['legibility']): string {
  if (!l) return ''
  return `${l.tier ?? ''}|${l.contrast ?? ''}`
}

export function useGlassSurface(host: RefObject<HTMLElement | null>, o: GlassSurfaceOptions): void {
  const epoch = useSyncExternalStore(subscribeStyleEpoch, getStyleEpoch, getStyleEpoch)
  const controllerRef = useRef<GlassSurfaceController | null>(null)
  const syncRef = useRef<() => void>(() => {})
  const optionsRef = useRef(o)
  const epochRef = useRef(epoch)
  useLayoutEffect(() => {
    optionsRef.current = o
    epochRef.current = epoch
  })

  const { enabled } = o
  const restingKey = `${o.tone ? 1 : 0}|${o.blur ?? ''}|${o.saturate ?? ''}|${o.styleKey}|${epoch}`
  const legibilityKey = legibilityKeyOf(o.legibility)
  const refractionKey = refractionKeyOf(o.refraction)

  useLayoutEffect(() => {
    const el = host.current
    if (!enabled || !el) return
    let resting: RestingGlass | null = null
    let ready = false
    let appliedRestingKey = ''
    let appliedLegibilityKey = ''
    let appliedLegibilityProbe: GlassLegibilityOptions['probe'] | undefined
    let appliedForeground = ''
    let appliedRefract: boolean | null = null
    let appliedRefractionKey = ''
    let drawnGeom = ''
    let lastBox: { x: number; y: number; width: number; height: number } | null = null
    let lastRadius = 0
    let hasDrawn = false
    let hostSize = { width: 0, height: 0 }

    const controller = new GlassSurfaceController({
      container: el,
      backdropTarget: 'container',
      overlayRenderer: createGlassOverlayRenderer({ context: 'shared' }),
      mode: optionsRef.current.refract ? 'refract' : 'frosted',
      observeResize: true,
      // 构造时会同步回调一次，此时控制器尚未赋值
      onResize: (size) => {
        hostSize = size
        if (!ready) return
        if (!size.width || !size.height) {
          if (hasDrawn) {
            hasDrawn = false
            drawnGeom = ''
            lastBox = null
            controller.clear()
          }
          return
        }
        // 从隐藏变为可见或选项在隐藏期间变化时一并同步，同时测量最新几何尺寸
        sync(false, true)
      },
    })
    const record: SurfaceRecord = { controller, glass: null, refraction: optionsRef.current.refraction }
    const initialSize = controller.getContainerSize()
    if (initialSize) hostSize = initialSize
    const overlay = controller.getElements().overlayCanvas
    overlay?.setAttribute('data-sessile-layer', 'overlay')

    function currentRestingKey() {
      const opts = optionsRef.current
      return `${opts.tone ? 1 : 0}|${opts.blur ?? ''}|${opts.saturate ?? ''}|${opts.styleKey}|${epochRef.current}`
    }

    function draw(force: boolean, measure: boolean) {
      if (!el || !resting) return
      const opts = optionsRef.current
      const rKey = refractionKeyOf(opts.refraction)
      let box = lastBox
      let radius = lastRadius
      if (measure || !box) {
        const cs = getComputedStyle(el)
        const { width: w, height: h } = borderBoxSize(el, cs)
        if (!w || !h) {
          if (hasDrawn) {
            hasDrawn = false
            drawnGeom = ''
            lastBox = null
            controller.clear()
          }
          return
        }
        const bl = parseFloat(cs.borderLeftWidth) || 0
        const bt = parseFloat(cs.borderTopWidth) || 0
        radius = Math.min(parseFloat(cs.borderTopLeftRadius) || 0, Math.min(w, h) / 2)
        const geom = `${w}|${h}|${bl}|${bt}|${radius}`
        if (!force && hasDrawn && geom === drawnGeom && rKey === appliedRefractionKey) return
        // 子层以内边距盒为原点，宿主边框盒左上角在 (-border)
        box = { x: -bl, y: -bt, width: w, height: h }
        drawnGeom = geom
        lastBox = box
        lastRadius = radius
      } else if (!force && hasDrawn && rKey === appliedRefractionKey) {
        return
      }
      appliedRefractionKey = rKey
      hasDrawn = true
      record.glass = resting
      record.refraction = opts.refraction
      controller.render(restingSurfaceFrame(resting, box, radius, opts.refraction))
    }

    const sync = (isInitial: boolean, measure = false) => {
      const opts = optionsRef.current
      const nextRestingKey = currentRestingKey()
      const nextLegibilityKey = legibilityKeyOf(opts.legibility)
      const nextRefractionKey = refractionKeyOf(opts.refraction)
      const nextProbe = opts.legibility?.probe

      // 隐藏元素（如桌面下隐藏的 SideNav / MobileTabBar）不触发静息样式读取与渲染，等可见时再按需初始化
      if (!hostSize.width || !hostSize.height) {
        if (hasDrawn) {
          hasDrawn = false
          drawnGeom = ''
          lastBox = null
          controller.clear()
        }
        return
      }

      const restingChanged = !resting || nextRestingKey !== appliedRestingKey
      const refractChanged = appliedRefract !== opts.refract
      const refractionChanged = nextRefractionKey !== appliedRefractionKey

      if (restingChanged) {
        resting = readRestingGlass(el, opts)
        appliedRestingKey = nextRestingKey
        if (import.meta.env.DEV && isScrollContainer(getComputedStyle(el))) {
          console.warn('[glass] 玻璃宿主不能是滚动容器，边缘会跟着内容滚走；把滚动放进 <GlassScroll>。', el)
        }
        // 首帧在读完静息样式后再挂 data-sessile，避免刚挂上又被 readRestingStyles 摘掉引发多余样式重算
        if (!el.hasAttribute(SURFACE_ATTR)) el.setAttribute(SURFACE_ATTR, '')
      }

      if (!resting) return

      const nextFg = `${resting.foreground[0]},${resting.foreground[1]},${resting.foreground[2]}`
      const legibilityChanged =
        isInitial
          ? Boolean(opts.legibility)
          : nextLegibilityKey !== appliedLegibilityKey || nextProbe !== appliedLegibilityProbe || (Boolean(opts.legibility) && nextFg !== appliedForeground)

      if (!restingChanged && !refractChanged && !refractionChanged && !legibilityChanged && hasDrawn) {
        if (measure) draw(false, true)
        return
      }

      let renderedBySetter = false
      if (refractChanged) {
        const nextMode = opts.refract ? 'refract' : 'frosted'
        if (controller.getMode() !== nextMode) {
          controller.setMode(nextMode)
          if (hasDrawn) renderedBySetter = true
        }
        appliedRefract = opts.refract
      }
      if (restingChanged && controller.getTheme() !== resting.theme) {
        controller.setTheme(resting.theme)
        if (hasDrawn) renderedBySetter = true
      }
      if (legibilityChanged) {
        appliedLegibilityKey = nextLegibilityKey
        appliedLegibilityProbe = nextProbe
        appliedForeground = nextFg
        // 仅在可读性档位或前景色变化时重建状态；纯折射参数切换不重置平滑历史
        controller.setLegibility(
          opts.legibility ? createGlassLegibility({ ...opts.legibility, foreground: resting.foreground }) : null,
        )
        if (hasDrawn) renderedBySetter = true
      } else if (isInitial) {
        appliedLegibilityKey = ''
        appliedLegibilityProbe = undefined
        appliedForeground = nextFg
      }

      // 若已有绘制帧且仅有 mode/legibility 变化（resting 与 refraction 未变），setter 已触发一次 render，无需重复绘制；若同时伴随尺寸变化则再按需校验几何
      if (!hasDrawn || restingChanged || refractionChanged || !renderedBySetter) {
        draw(restingChanged || refractionChanged || !hasDrawn, measure || !hasDrawn || restingChanged)
      } else if (measure) {
        draw(false, true)
      }
    }

    surfaces.set(el, record)
    controllerRef.current = controller
    syncRef.current = () => sync(false)
    ready = true
    sync(true)
    if (!el.hasAttribute(SURFACE_ATTR)) el.setAttribute(SURFACE_ATTR, '')

    return () => {
      surfaces.delete(el)
      controller.dispose()
      el.removeAttribute(SURFACE_ATTR)
      controllerRef.current = null
      syncRef.current = () => {}
    }
  }, [enabled, host])

  useEffect(() => {
    syncRef.current()
  }, [o.refract, restingKey, refractionKey, legibilityKey, o.legibility?.probe])
}
