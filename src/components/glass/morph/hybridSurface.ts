import { readRestingGlass, type RestingGlass, type RestingSurface } from '@/components/glass/surface'
import {
  interpolateOpticalMaterial,
  interpolateVeilOptics,
  type BackdropVeilOptics,
  type GlassFieldState,
  type OpticalMaterial,
  type Rect,
} from '@sessile/core'
import { createGlassOverlayRenderer } from '@sessile/core/overlay'
import {
  GlassSurfaceController,
  type GlassSurfaceElements,
  type GlassSurfaceFrame,
  type SurfaceRenderMode,
} from '@sessile/dom'
import {
  POPOVER_MORPH_DEFAULTS,
  computePopoverTargetRect,
  type PopoverFrameGeometry,
  type PopoverMotionState,
} from '@sessile/presets'

export const OVERLAY_UNION_PADDING_PX = 48
export const CONTEXT_MENU_EDGE_MARGIN = 12

export interface ContextMenuPoint {
  x: number
  y: number
  /** 可选避让区域（例如从触发卡片下方/上方展开） */
  avoidRect?: Rect
}

/** 用 PrismUI `belowPoint` 策略计算右键菜单落点，下方放不下时自动翻到点击位置上方并贴边收紧。 */
export function resolvePointCardRect(
  at: ContextMenuPoint,
  width: number,
  height: number,
  restingRadius?: number,
): Rect {
  const viewportSize = typeof window !== 'undefined'
    ? { width: window.innerWidth, height: window.innerHeight }
    : { width: 1280, height: 800 }
  return computePopoverTargetRect(
    {
      anchorRect: { x: at.x, y: at.y, width: 0, height: 0 },
      avoidRect: at.avoidRect,
      placement: 'belowPoint',
      bareSource: true,
      viewportSize,
    },
    {
      size: { width: Math.max(0, width), height: Math.max(0, height) },
      avoidGap: at.avoidRect ? POPOVER_MORPH_DEFAULTS.avoidGap : 0,
      screenMargin: CONTEXT_MENU_EDGE_MARGIN,
      restingRadius,
    },
  )
}

/** Computes padded bounding box covering both the anchor and resting menu card. */
export function computeTransitionBounds(anchorBox: Rect, restingCardRect: Rect): Rect {
  const dyCenters = Math.abs(
    restingCardRect.y + restingCardRect.height * 0.5 - (anchorBox.y + anchorBox.height * 0.5),
  )
  const pad = OVERLAY_UNION_PADDING_PX + Math.max(64, Math.ceil(dyCenters * 0.25))
  const minX = Math.floor(Math.min(anchorBox.x, restingCardRect.x) - pad)
  const minY = Math.floor(Math.min(anchorBox.y, restingCardRect.y) - pad)
  const maxX = Math.ceil(
    Math.max(anchorBox.x + anchorBox.width, restingCardRect.x + restingCardRect.width) + pad,
  )
  const maxY = Math.ceil(
    Math.max(anchorBox.y + anchorBox.height, restingCardRect.y + restingCardRect.height) + pad,
  )
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  }
}

/**
 * `keepLayer`：形变落定后保留 `will-change: transform`。非整数显示缩放下面板常落在小数设备像素上，
 * 有无这一项时 SVG 图标对齐整像素的方式不同（文字不受影响），撤掉它会让图标在落定瞬间单独跳一像素。
 */
export function clearPanelMorphStyles(
  panelEl: HTMLElement,
  { clearTransition = false, keepLayer = false }: { clearTransition?: boolean; keepLayer?: boolean } = {},
): void {
  panelEl.removeAttribute('data-morphing')
  panelEl.style.transform = ''
  panelEl.style.transformOrigin = ''
  panelEl.style.opacity = ''
  panelEl.style.filter = ''
  panelEl.style.clipPath = ''
  panelEl.style.willChange = keepLayer ? 'transform' : ''
  if (clearTransition) {
    panelEl.style.transition = ''
  }
}

/** Updates live-DOM panel transform, clip-path, blur, and opacity while morphing. */
export function applyPanelMorphFrame(
  panelEl: HTMLElement,
  geometry: PopoverFrameGeometry,
  restingCardSize: { width: number; height: number },
  mState: PopoverMotionState,
): void {
  const ct = geometry.contentTransform
  const safeScale = Math.max(ct.scale, 1e-3)
  const clipX = Math.max(0, (restingCardSize.width - geometry.platter.size.width / safeScale) * 0.5)
  const clipY = Math.max(0, (restingCardSize.height - geometry.platter.size.height / safeScale) * 0.5)
  const clipR = geometry.platter.radius / safeScale

  panelEl.setAttribute('data-morphing', 'true')
  panelEl.style.transformOrigin = 'center center'
  panelEl.style.willChange = 'transform, opacity, clip-path'
  panelEl.style.transform = `translate3d(${ct.translateX.toFixed(2)}px, ${ct.translateY.toFixed(2)}px, 0) scale(${ct.scale.toFixed(4)})`
  panelEl.style.opacity = `${mState.contentOpacity}`
  panelEl.style.filter = mState.contentBlurPx > 0.05 ? `blur(${mState.contentBlurPx.toFixed(2)}px)` : 'none'
  panelEl.style.clipPath = `inset(${clipY.toFixed(2)}px ${clipX.toFixed(2)}px round ${clipR.toFixed(2)}px)`
}


/*
 * 形变玻璃交给 @sessile/dom 的 layers 模式 GlassSurfaceController，和静态玻璃同一条管线：
 * 宿主提供三层（不裁切的 Route B3 折射层、按轮廓裁切的底色层、边缘叠加层），控制器每帧写它们的
 * 位置、滤镜和底色。形变专有的输入只有场几何和起止材质插值；落点的材质、折射配置、模式和可读性取自面板
 * 静态玻璃最近一次绘制的输入（getRestingSurface），折射采样盒由 Sessile 按场算：收拢成单个圆角
 * 矩形时就是它不取整的边框盒，和静息玻璃采样同一块背景，落定交接不跳。
 */

/** 形变落点：面板静态玻璃绘制所用的材质、折射配置、模式和可读性响应 */
export type MorphTarget = RestingSurface

/** 形变起点：插值到落点材质 */
export interface MorphStart {
  material: OpticalMaterial
  veilOptics?: BackdropVeilOptics
}

const NEUTRAL_VEIL: BackdropVeilOptics = { brightness: 1, contrast: 1, contrastFirst: false }

/**
 * 面板没有静态玻璃（纯色档、flat）时宿主是纯 CSS 的不透明表面：直接读它静息时的 CSS，
 * 形变按纯色画，落定时颜色、描边和投影与 CSS 一致。
 */
export function readSolidMorphTarget(panelEl: HTMLElement): MorphTarget {
  return {
    glass: readRestingGlass(panelEl, { blur: null, saturate: null, tone: false }),
    refraction: {},
    mode: 'solid',
    legibility: null,
  }
}

const landingMaterials = new WeakMap<RestingGlass, OpticalMaterial>()

/**
 * 形变叠加层要画的静息材质。静息时外投影由 CSS 画在宿主上，形变期间宿主的 box-shadow 被关掉、
 * 还被 clip-path 裁着，只能由叠加层按同一次读取得到的 CSS 投影来画。
 */
export function morphLandingMaterial(glass: RestingGlass): OpticalMaterial {
  let material = landingMaterials.get(glass)
  if (!material) {
    material = { ...glass.material, ...glass.shadow }
    landingMaterials.set(glass, material)
  }
  return material
}

/** 玻璃触发器：从它静息时的样子长出来 */
export function glassMorphStart(trigger: RestingGlass): MorphStart {
  return { material: morphLandingMaterial(trigger), veilOptics: trigger.veilOptics }
}

/** 裸图标触发器：从去掉描边、内发光与外投影的面板材质长出来 */
export function bareMorphStart(panel: RestingGlass): MorphStart {
  const m = panel.material
  return {
    material: {
      ...m,
      borderRgba: m.borderRgba ? [m.borderRgba[0], m.borderRgba[1], m.borderRgba[2], 0] : undefined,
      hairlineSideAlpha: 0,
      hairlineCornerAlpha: 0,
      hairlineFlatAlpha: 0,
      rimOpacity: 0,
      shadowBlur: 0,
      shadowOffsetY: 0,
      shadowAlpha: 0,
    },
    veilOptics: panel.veilOptics,
  }
}

/** 形变一帧。styleMix 到 1 时材质、遮罩和折射配置就是静态玻璃那一份，不经插值 */
export function morphSurfaceFrame({
  field,
  bounds,
  styleMix,
  target,
  start,
  opacity,
  blurBumpPx,
}: {
  field: GlassFieldState
  /** 叠加层与底色层的固定画布（transitionBounds），整段过渡不改尺寸 */
  bounds: Rect
  styleMix: number
  target: MorphTarget
  start: MorphStart
  opacity: number
  blurBumpPx: number
}): GlassSurfaceFrame {
  const landing = morphLandingMaterial(target.glass)
  const landed = styleMix >= 1
  return {
    field,
    bounds,
    material: landed ? landing : interpolateOpticalMaterial(start.material, landing, styleMix),
    veilOptics: landed
      ? target.glass.veilOptics
      : interpolateVeilOptics(start.veilOptics ?? NEUTRAL_VEIL, target.glass.veilOptics ?? NEUTRAL_VEIL, styleMix),
    theme: target.glass.theme,
    refraction: target.refraction,
    // 沿用静态玻璃已解析的可读性响应：同一层膜、同一张滤镜表和边缘补偿，不另起一套平滑
    legibility: target.legibility,
    opacity,
    blurBumpPx,
  }
}

/** 宿主提供的三层交给控制器；叠加层与静态玻璃共用页面级 WebGL2 上下文 */
export function createMorphSurface(elements: Required<GlassSurfaceElements>, filterId: string): GlassSurfaceController {
  return new GlassSurfaceController({
    elements,
    filterId,
    overlayRenderer: createGlassOverlayRenderer({ context: 'shared' }),
    // 每帧由 frame.theme 指定，这里只免去构造时按元素推断
    theme: 'dark',
  })
}

/** 模式跟着落点的静态玻璃走（透镜关掉、动态背景暂停折射时随之退回毛玻璃） */
export function renderMorphSurface(surface: GlassSurfaceController, mode: SurfaceRenderMode, frame: GlassSurfaceFrame): void {
  if (surface.getMode() !== mode) surface.setMode(mode)
  surface.render(frame)
}
