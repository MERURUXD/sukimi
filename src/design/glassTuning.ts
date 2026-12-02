import type { RefractionProfileName } from '@sessile/core'
import { useEffect } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { preferenceKey } from '@/lib/demo'
import { t } from '@/i18n'

/**
 * 液态折射的可调参数。默认使用「通透」，深浅模式分别保存；
 * 用户可在设置页调整，结果存在本地并作用到整个应用。
 */
export interface GlassTuning {
  /** 边缘透镜带宽度（px）；0 = 按组件短边自动（约 30%，6–22px） */
  bezel: number
  /** 折射强度：边缘厚度比，决定 Snell 光线偏折上限 */
  strength: number
  /** 折射率（1.0 = 空气，1.5 = 标准玻璃） */
  ior: number
  /** 边缘截面形状 */
  profile: RefractionProfileName
  /** 色散（px）：0 = 关闭 */
  dispersion: number
  /** 阿贝数（V_d）：0 = 关闭物理色散（使用线性色散）；正值启用 Cauchy / 阿贝数物理色散 */
  abbeNumber: number
  /** 镜缘环境反射（0–1）：0 = 关闭，正值让玻璃倒角实时映出周围背景色 */
  rimReflection: number
  /** 背景模糊（px）：普通 / 浮在内容上的密集条 */
  blur: number
  denseBlur: number
  /** 底色浓度（%）：在玻璃上叠多少中性白 / 近黑 */
  tint: number
  denseTint: number
  saturate: number
}

export type GlassTheme = 'light' | 'dark'
export type GlassPreset = 'clear' | 'prism'
export type GlassNumericKey = Exclude<keyof GlassTuning, 'profile'>

export const GLASS_PROFILES: readonly RefractionProfileName[] = ['squircle', 'c2-squircle', 'circle', 'parabolic', 'lip']

export const DEFAULT_ABBE_NUMBER = 24
export const ABBE_NUMBER_RANGE = { min: 10, max: 70, step: 1 } as const

/** 按当前色散模式解析传给 Sessile 的线性色散与阿贝数：启用物理色散时屏蔽线性偏移，避免双重叠加。 */
export function resolveGlassDispersion(
  tuning: Pick<GlassTuning, 'dispersion' | 'abbeNumber'>,
): { dispersion: number; abbeNumber: number } {
  return tuning.abbeNumber > 0
    ? { dispersion: 0, abbeNumber: tuning.abbeNumber }
    : { dispersion: tuning.dispersion, abbeNumber: 0 }
}

/**
 * Snell 几何光学与防折返钳位（caustics: false）下，squircle 截面在 ior=1.5、strength=1.32 时
 * 单倍最大位移约占透镜带宽度的 46.7%。通过统一倍率 2.7 把折射幅度和 ±10.6% 色散比例
 * 标定回经典强折射（~1.26–1.32 × bezel）的视觉质感，同时保留物理边缘曲线与无黑边特性。
 */
export const GLASS_REFRACT_SCALE_MULTIPLIER = 2.7

export const GLASS_DEFAULTS: GlassTuning = {
  bezel: 30,
  strength: 1.32,
  ior: 1.5,
  profile: 'squircle',
  // 在约 20px 宽的透镜带上接近 Lumno 的 ±15%，保留滑块原有的固定偏移单位。
  dispersion: 8,
  abbeNumber: 0,
  rimReflection: 0.3,
  blur: 2,
  denseBlur: 2,
  tint: 20,
  denseTint: 20,
  saturate: 1.6,
}

export const PRISM_GLASS_DEFAULTS: GlassTuning = {
  bezel: 20,
  strength: 1.5,
  ior: 1.65,
  profile: 'squircle',
  dispersion: 0,
  abbeNumber: 0,
  rimReflection: 0.3,
  blur: 3,
  denseBlur: 12,
  tint: 40,
  denseTint: 40,
  saturate: 1.75,
}

/**
 * 通透：参考 Lumno 1.4.1 的搜索框和浮层，折射强度按 1.2 × 1.1 换算。
 * 浅色用固定 50% 的中性底色，为没有自适应着色时的文字保留对比。
 */
export function glassDefaults(theme: GlassTheme): GlassTuning {
  return theme === 'light' ? { ...GLASS_DEFAULTS, blur: 3, denseBlur: 3, tint: 50, denseTint: 50 } : { ...GLASS_DEFAULTS }
}

/** PrismUI 预设：20px 倒角透镜、柔和模糊与较高饱和透亮底色。 */
export function prismGlassDefaults(theme: GlassTheme): GlassTuning {
  return theme === 'light'
    ? { ...PRISM_GLASS_DEFAULTS, tint: 55, denseTint: 55, saturate: 2.0 }
    : { ...PRISM_GLASS_DEFAULTS }
}

export function presetDefaults(preset: GlassPreset, theme: GlassTheme): GlassTuning {
  return preset === 'prism' ? prismGlassDefaults(theme) : glassDefaults(theme)
}

export const GLASS_PARAMS: { key: GlassNumericKey; label: string; min: number; max: number; step: number; hint?: string }[] = [
  { key: 'bezel', label: t('misc.glass.bezel'), min: 0, max: 40, step: 1, hint: t('misc.glass.bezelHint') },
  { key: 'strength', label: t('misc.glass.strength'), min: 0, max: 2, step: 0.01 },
  { key: 'ior', label: t('misc.glass.ior'), min: 1, max: 2.2, step: 0.05, hint: t('misc.glass.iorHint') },
  { key: 'dispersion', label: t('misc.glass.dispersion'), min: 0, max: 8, step: 0.5, hint: t('misc.glass.dispersionHint') },
  { key: 'rimReflection', label: t('misc.glass.rimReflection'), min: 0, max: 1, step: 0.05, hint: t('misc.glass.rimReflectionHint') },
  { key: 'blur', label: t('misc.glass.blur'), min: 0, max: 30, step: 1 },
  { key: 'denseBlur', label: t('misc.glass.denseBlur'), min: 0, max: 30, step: 1, hint: t('misc.glass.denseBlurHint') },
  { key: 'tint', label: t('misc.glass.tint'), min: 0, max: 100, step: 5 },
  { key: 'denseTint', label: t('misc.glass.denseTint'), min: 0, max: 100, step: 5 },
  { key: 'saturate', label: t('misc.glass.saturate'), min: 1, max: 2.5, step: 0.05 },
]

interface LegacyGlassProfile extends Partial<GlassTuning> {
  tone?: 'tint' | 'veil'
  saved?: { veil?: Partial<GlassTuning> }
}

/** 规范化单主题参数；旧经典配置优先恢复曾保存的通透参数，否则使用目标预设默认值。 */
function normalizeProfile(saved: LegacyGlassProfile | undefined, theme: GlassTheme, preset: GlassPreset = 'clear'): GlassTuning {
  const source = saved?.tone === 'tint' ? saved.saved?.veil : saved
  const profile = presetDefaults(preset, theme)
  for (const { key } of GLASS_PARAMS) {
    const value = source?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (key === 'ior') profile[key] = Math.max(1, value)
      else if (key === 'rimReflection') profile[key] = Math.min(1, Math.max(0, value))
      else profile[key] = value
    }
  }
  if (typeof source?.abbeNumber === 'number' && Number.isFinite(source.abbeNumber)) {
    profile.abbeNumber =
      source.abbeNumber <= 0
        ? 0
        : Math.min(ABBE_NUMBER_RANGE.max, Math.max(ABBE_NUMBER_RANGE.min, source.abbeNumber))
  }
  if (source?.profile && (GLASS_PROFILES as readonly string[]).includes(source.profile)) {
    profile.profile = source.profile
  }
  return profile
}

function defaultPresetsMap(): Record<GlassPreset, Record<GlassTheme, GlassTuning>> {
  return {
    clear: { light: glassDefaults('light'), dark: glassDefaults('dark') },
    prism: { light: prismGlassDefaults('light'), dark: prismGlassDefaults('dark') },
  }
}

interface GlassTuningStore extends GlassTuning {
  preset: GlassPreset
  theme: GlassTheme
  profiles: Record<GlassTheme, GlassTuning>
  presets: Record<GlassPreset, Record<GlassTheme, GlassTuning>>
  setPreset: (preset: GlassPreset) => void
  setTheme: (theme: GlassTheme) => void
  set: (p: Partial<GlassTuning>) => void
  reset: () => void
}

const initialTheme: GlassTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'

export const useGlassTuning = create<GlassTuningStore>()(
  persist(
    (set) => {
      const presets = defaultPresetsMap()
      return {
        ...presets.clear[initialTheme],
        preset: 'clear',
        theme: initialTheme,
        profiles: { ...presets.clear },
        presets,
        setPreset: (preset) =>
          set((s) => {
            if (s.preset === preset) return {}
            const nextProfiles = s.presets[preset]
            return { ...nextProfiles[s.theme], preset, profiles: { ...nextProfiles } }
          }),
        setTheme: (theme) => set((s) => s.theme === theme ? {} : { ...s.presets[s.preset][theme], theme }),
        set: (p) =>
          set((s) => {
            const profile = { ...s.presets[s.preset][s.theme], ...p }
            const nextProfiles = { ...s.presets[s.preset], [s.theme]: profile }
            return {
              ...profile,
              profiles: nextProfiles,
              presets: { ...s.presets, [s.preset]: nextProfiles },
            }
          }),
        reset: () =>
          set((s) => {
            const profile = presetDefaults(s.preset, s.theme)
            const nextProfiles = { ...s.presets[s.preset], [s.theme]: profile }
            return {
              ...profile,
              profiles: nextProfiles,
              presets: { ...s.presets, [s.preset]: nextProfiles },
            }
          }),
      }
    },
    {
      name: preferenceKey('suwayomi-web.glass'),
      version: 4,
      partialize: ({ preset, profiles, presets }) => ({ preset, profiles, presets }),
      migrate: (saved, version) => {
        if (version >= 2) return saved
        // 早期版本共用一组参数，没有 tone 的存储属于经典预设。
        const previous = { tone: 'tint' as const, ...saved as LegacyGlassProfile }
        return { profiles: { light: previous, dark: previous } }
      },
      merge: (saved, current) => {
        const stored = saved as {
          preset?: GlassPreset
          profiles?: Partial<Record<GlassTheme, LegacyGlassProfile>>
          presets?: Partial<Record<GlassPreset, Partial<Record<GlassTheme, LegacyGlassProfile>>>>
        } | undefined
        const preset: GlassPreset = stored?.preset === 'prism' ? 'prism' : 'clear'
        const clearSource = stored?.presets?.clear ?? (preset === 'clear' ? stored?.profiles : undefined)
        const prismSource = stored?.presets?.prism ?? (preset === 'prism' ? stored?.profiles : undefined)
        const presets: Record<GlassPreset, Record<GlassTheme, GlassTuning>> = {
          clear: {
            light: normalizeProfile(clearSource?.light, 'light', 'clear'),
            dark: normalizeProfile(clearSource?.dark, 'dark', 'clear'),
          },
          prism: {
            light: normalizeProfile(prismSource?.light, 'light', 'prism'),
            dark: normalizeProfile(prismSource?.dark, 'dark', 'prism'),
          },
        }
        const profiles = { ...presets[preset] }
        return { ...current, ...profiles[current.theme], preset, profiles, presets }
      },
    },
  ),
)

/** 把预设与底色浓度写到 <html>（.glass[data-refract] 使用） */
export function useApplyGlassTuning() {
  const preset = useGlassTuning((s) => s.preset)
  const tint = useGlassTuning((s) => s.tint)
  const denseTint = useGlassTuning((s) => s.denseTint)
  useEffect(() => {
    const el = document.documentElement
    el.dataset.glassPreset = preset
    el.style.setProperty('--refract-tint', `${tint}%`)
    el.style.setProperty('--refract-tint-dense', `${denseTint}%`)
  }, [preset, tint, denseTint])
}
