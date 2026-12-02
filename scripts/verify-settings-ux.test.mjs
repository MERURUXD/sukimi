import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const require = createRequire(import.meta.url)

// 使用正式 zustand 持久化，只替换浏览器存储和入口键，逐例隔离。
function glassFixture(theme = 'light', saved) {
  const data = new Map(saved ? [['suwayomi-web.glass.demo', JSON.stringify(saved)]] : [])
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
  const middleware = require('zustand/middleware')
  const exports = {}
  runInNewContext(ts.transpileModule(read('src/design/glassTuning.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, {
    exports,
    require: name => {
      if (name === '@/lib/demo') return { preferenceKey: key => `${key}.demo` }
      if (name === '@/i18n') return { t: key => key }
      if (name === 'zustand/middleware') return {
        ...middleware,
        persist: (config, options) => middleware.persist(config, { ...options, storage: middleware.createJSONStorage(() => storage) }),
      }
      return require(name)
    },
    document: { documentElement: { dataset: { theme } } },
  })
  return { store: exports.useGlassTuning, defaults: exports.GLASS_DEFAULTS, data, module: exports }
}

// 执行正式页面主题钩子，保留真实玻璃 store；逐次挂载/卸载布局副作用。
function pageThemeFixture(theme = 'light') {
  const glass = glassFixture(theme)
  const cleanups = []
  const document = { documentElement: { dataset: { theme } } }
  const media = { matches: false }
  const exports = {}
  let persistOptions
  runInNewContext(ts.transpileModule(read('src/design/settings.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, {
    exports, document, navigator: { hardwareConcurrency: 8 }, window: { matchMedia: () => media },
    require: name => {
      if (name === 'react') return { useLayoutEffect: effect => cleanups.push(effect()) }
      if (name === './glassTuning') return glass.module
      if (name === '@/lib/demo') return { preferenceKey: key => `${key}.demo` }
      if (name === './defaultGlass') return { defaultGlass: () => 'refract' }
      if (name === '@/features/home/preferences') return { normalizeHomePreferences: () => ({}) }
      if (name === 'zustand/middleware') return { persist: (config, options) => ((persistOptions = options), config) }
      return require(name)
    },
  })
  exports.useAppearance.getState().setTheme(theme)
  return { ...exports, glass: glass.store, document, media, cleanups, persistOptions }
}

test('阅读器主题：深色背景使用深色玻璃参数，切白底与退出时恢复对应参数', () => {
  const f = pageThemeFixture()
  f.glass.getState().set({ denseTint: 95, denseBlur: 20 })
  f.glass.getState().setTheme('dark')
  f.glass.getState().set({ denseTint: 25, denseBlur: 2 })
  f.glass.getState().setTheme('light')
  const profiles = JSON.stringify(f.glass.getState().profiles)
  f.useForceTheme('dark')
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
  assert.equal(f.glass.getState().denseTint, 25)
  assert.equal(f.glass.getState().denseBlur, 2)
  assert.equal(f.useAppearance.getState().theme, 'light', '阅读器不能改写全站偏好')
  f.cleanups.pop()()
  f.useForceTheme('light')
  assert.equal(f.glass.getState().denseTint, 95)
  f.cleanups.pop()()
  assert.equal(f.themeForced(), false)
  assert.equal(f.document.documentElement.dataset.theme, 'light')
  assert.equal(JSON.stringify(f.glass.getState().profiles), profiles, '进出阅读器不改写两套参数')
})

test('页面主题：画廊深色保持兼容，重叠页面按挂载顺序生效，卸载恢复系统主题', () => {
  const f = pageThemeFixture('system')
  f.useForceDark()
  const darkCleanup = f.cleanups.pop()
  f.useForceTheme('light')
  const lightCleanup = f.cleanups.pop()
  assert.equal(f.document.documentElement.dataset.theme, 'light')
  darkCleanup()
  assert.equal(f.themeForced(), true)
  assert.equal(f.document.documentElement.dataset.theme, 'light')
  f.media.matches = true
  lightCleanup()
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
  assert.equal(f.glass.getState().theme, 'dark')
  assert.equal(f.themeForced(), false)
})

test('玻璃参数：只保留通透，深浅模式分别保存滑块，恢复默认只影响当前模式', () => {
  const { store, defaults } = glassFixture()
  const state = () => store.getState()
  for (const [theme, tint, blur] of [['light', 50, 3], ['dark', 20, 2]]) {
    const fresh = glassFixture(theme).store.getState()
    assert.equal('tone' in fresh, false)
    assert.equal('switchPreset' in fresh, false)
    assert.equal('saved' in fresh, false)
    assert.equal(fresh.tint, tint)
    assert.equal(fresh.denseTint, tint)
    assert.equal(fresh.blur, blur)
    assert.equal(fresh.denseBlur, blur)
  }
  state().set({ strength: 0.4 })
  state().set({ blur: 9 })
  state().setTheme('dark')
  assert.equal(state().strength, defaults.strength)
  state().set({ tint: 65 })
  state().set({ blur: 15 })
  state().setTheme('light')
  assert.equal(state().blur, 9)
  assert.equal(state().strength, 0.4)
  state().reset()
  assert.equal(state().tint, 50)
  assert.equal(state().denseTint, 50)
  assert.equal(state().blur, 3)
  assert.equal(state().denseBlur, 3)
  assert.equal(state().strength, defaults.strength)
  state().setTheme('dark')
  assert.equal(state().blur, 15)
  assert.equal(state().tint, 65)
  state().reset()
  assert.equal(state().tint, 20)
  assert.equal(state().denseTint, 20)
  assert.equal(state().blur, 2)
  assert.equal(state().denseBlur, 2)
})

test('玻璃参数：旧共用存储保留通透参数，刷新时选择当前生效主题', () => {
  const original = glassFixture()
  const legacy = { ...original.defaults, tone: 'veil', blur: 11, saved: { tint: { ...original.defaults, tint: 70 } } }
  const { store, data } = glassFixture('dark', { version: 1, state: legacy })
  assert.equal(store.getState().blur, 11)
  store.getState().setTheme('light')
  assert.equal(store.getState().blur, 11)
  store.getState().set({ strength: 0.25 })
  const persisted = JSON.parse(data.get('suwayomi-web.glass.demo'))
  assert.equal(persisted.version, 4)
  assert.equal('tone' in persisted.state.profiles.light, false)
  assert.equal('saved' in persisted.state.profiles.light, false)
  assert.equal(data.size, 1)
  const reloaded = glassFixture('light', persisted).store
  assert.equal(reloaded.getState().strength, 0.25)
  reloaded.getState().setTheme('dark')
  assert.equal(reloaded.getState().blur, 11)
})

test('玻璃参数：旧经典配置恢复缓存的通透，缺少缓存时按主题使用通透默认值', () => {
  const { defaults } = glassFixture()
  const saved = { version: 2, state: { profiles: {
    light: { ...defaults, tone: 'tint', strength: 0.1, tint: 95, saved: { veil: { ...defaults, blur: 8, tint: 55 } } },
    dark: { ...defaults, tone: 'tint', strength: 0.2, tint: 90, saved: {} },
  } } }
  const { store, data } = glassFixture('light', saved)
  assert.equal(store.getState().blur, 8)
  assert.equal(store.getState().tint, 55)
  assert.equal(store.getState().strength, defaults.strength)
  store.getState().setTheme('dark')
  assert.equal(store.getState().tint, 20)
  assert.equal(store.getState().strength, defaults.strength)
  assert.equal(store.getState().blur, 2)
  const persisted = JSON.parse(data.get('suwayomi-web.glass.demo'))
  assert.equal(persisted.version, 4)
  for (const profile of Object.values(persisted.state.profiles)) {
    assert.equal('tone' in profile, false)
    assert.equal('saved' in profile, false)
  }
  const reloaded = glassFixture('light', persisted).store
  assert.equal(reloaded.getState().blur, 8)
  assert.equal(reloaded.getState().tint, 55)

  for (const version of [0, 1]) {
    for (const tone of [undefined, 'tint']) {
      for (const [theme, tint] of [['light', 50], ['dark', 20]]) {
        const legacy = { ...defaults, tint: 95, strength: 0.1 }
        if (tone) legacy.tone = tone
        const fresh = glassFixture(theme, { version, state: legacy }).store.getState()
        assert.equal(fresh.tint, tint)
        assert.equal(fresh.strength, defaults.strength)
      }
    }
  }
})

test('玻璃参数：分主题存储保留当前通透自定义值，缺少主题时补全默认参数', () => {
  const { defaults } = glassFixture()
  const saved = { version: 2, state: { profiles: {
    light: { ...defaults, tone: 'veil', tint: 75, denseBlur: 12, saved: { tint: { tint: 90 } } },
  } } }
  const { store } = glassFixture('light', saved)
  assert.equal(store.getState().tint, 75)
  assert.equal(store.getState().denseBlur, 12)
  store.getState().setTheme('dark')
  assert.equal(store.getState().tint, 20)
  assert.equal(store.getState().denseBlur, 2)
  store.getState().setTheme('light')
  assert.equal(store.getState().tint, 75)
  assert.equal(store.getState().denseBlur, 12)
})

test('共用设置组件：帮助可访问、支持 Escape 关闭，保存失败常驻反馈', () => {
  const parts = read('src/features/settings/parts.tsx')
  assert.match(parts, /aria-expanded=\{open\}/)
  assert.match(parts, /aria-controls=\{id\}/)
  // Escape 由 Popover 统一处理
  assert.match(read('src/components/ui/Popover.tsx'), /e\.key === 'Escape'/)
  assert.match(parts, /status === 'error'/)
  assert.match(parts, /role="alert"/)
})

test('外观设置：glassAdaptiveTint 默认为 false，并能持久化与安全合并', () => {
  const f = pageThemeFixture()
  assert.equal(f.useAppearance.getState().glassAdaptiveTint, false)
  f.useAppearance.getState().setGlassAdaptiveTint(true)
  assert.equal(f.useAppearance.getState().glassAdaptiveTint, true)
  f.useAppearance.getState().setGlassAdaptiveTint(false)
  assert.equal(f.useAppearance.getState().glassAdaptiveTint, false)

  // 强度默认标准、关闭开关时保留；旧偏好或非法值回落标准
  const state = f.useAppearance.getState()
  assert.equal(state.glassAdaptiveLevel, 'standard')
  state.setGlassAdaptiveLevel('high')
  assert.equal(f.useAppearance.getState().glassAdaptiveLevel, 'high')
  const { merge, partialize } = f.persistOptions
  assert.equal(partialize(f.useAppearance.getState()).glassAdaptiveLevel, 'high')
  const current = f.useAppearance.getState()
  assert.equal(merge({ glassAdaptiveTint: true, glassAdaptiveLevel: 'low' }, current).glassAdaptiveLevel, 'low')
  for (const saved of [undefined, {}, { glassAdaptiveTint: true }, { glassAdaptiveLevel: 'medium' }, { glassAdaptiveLevel: 2 }]) {
    assert.equal(merge(saved, current).glassAdaptiveLevel, 'standard')
  }
})

test('外观设置：popoverMotion 默认为 false，可开启与重新关闭并接入性能警告与 Popover', () => {
  const f = pageThemeFixture()
  assert.equal(f.useAppearance.getState().popoverMotion, false)
  f.useAppearance.getState().setPopoverMotion(true)
  assert.equal(f.useAppearance.getState().popoverMotion, true)
  f.useAppearance.getState().setPopoverMotion(false)
  assert.equal(f.useAppearance.getState().popoverMotion, false)
  const appearanceSrc = read('src/features/settings/tabs/AppearanceTab.tsx')
  assert.match(appearanceSrc, /popoverMotion/)
  assert.match(appearanceSrc, /popoverMotionWarn/)
  assert.match(read('src/i18n/zh-CN/settings.ts'), /popoverMotion:/)
  assert.match(read('src/i18n/zh-CN/settings.ts'), /popoverMotionWarn:/)
  assert.match(read('src/i18n/en/settings.ts'), /popoverMotion:/)
  assert.match(read('src/i18n/en/settings.ts'), /popoverMotionWarn:/)
})

test('设置布局验收页覆盖全部 12 个分栏所需的虚构查询，且拒绝真实写入', () => {
  const lab = read('src/features/dev/SettingsLayoutLab.tsx')
  for (const op of [
    'MultiUserSettings',
    'UserSettings',
    'ServerSettings',
    'ReaderMetaIndex',
    'Categories',
    'CategoriesFull',
    'ExtensionStores',
    'LastSync',
    'KoSyncStatus',
    'Trackers',
    'Users',
    'UserCodes',
    'SettingsAbout',
  ]) {
    assert.ok(lab.includes(`case '${op}':`), `SettingsLayoutLab 处理虚构查询 ${op}`)
  }
  assert.match(lab, /default:\s*observer\.error\(new Error\(/)
})

test('玻璃预设：支持在「通透」与「PrismUI」间切换，各自记忆深浅参数并独立重置', () => {
  const { store, defaults, data, module } = glassFixture('dark')
  const state = () => store.getState()
  assert.equal(state().preset, 'clear')
  state().set({ blur: 7 })
  state().setPreset('prism')
  assert.equal(state().preset, 'prism')
  assert.equal(state().bezel, module.PRISM_GLASS_DEFAULTS.bezel)
  assert.equal(state().blur, 3)
  assert.equal(state().denseBlur, 12)
  assert.equal(state().tint, 40)
  assert.equal(state().dispersion, 0)

  state().setTheme('light')
  assert.equal(state().tint, 55)
  assert.equal(state().saturate, 2.0)
  state().set({ denseBlur: 18 })

  state().setPreset('clear')
  assert.equal(state().preset, 'clear')
  assert.equal(state().blur, 3)
  state().setTheme('dark')
  assert.equal(state().blur, 7)

  state().setPreset('prism')
  state().setTheme('light')
  assert.equal(state().denseBlur, 18)
  state().reset()
  assert.equal(state().denseBlur, 12)
  assert.equal(state().tint, 55)

  const persisted = JSON.parse(data.get('suwayomi-web.glass.demo'))
  const reloaded = glassFixture('dark', persisted).store
  assert.equal(reloaded.getState().preset, 'prism')
  assert.equal(reloaded.getState().blur, 3)
  reloaded.getState().setPreset('clear')
  assert.equal(reloaded.getState().blur, 7)
  assert.equal(reloaded.getState().strength, defaults.strength)

  const appearance = read('src/features/settings/tabs/AppearanceTab.tsx')
  assert.match(appearance, /glassPresetClear/)
  assert.match(appearance, /glassPresetPrism/)
  assert.match(read('src/i18n/zh-CN/settings.ts'), /glassPresetPrism:\s*'PrismUI'/)
  assert.match(read('src/i18n/en/settings.ts'), /glassPresetPrism:\s*'PrismUI'/)
})

test('玻璃调参迁移：v3 旧数据（含 falloff）平滑迁移至 v4 并持久化 ior 与 profile', () => {
  const v3Persisted = {
    version: 3,
    state: {
      preset: 'clear',
      profiles: {
        dark: { bezel: 18, strength: 1.1, falloff: 3.4, blur: 6, tint: 35 },
        light: { bezel: 24, strength: 1.4, falloff: 2.2, denseTint: 60 },
      },
    },
  }
  const migrated = glassFixture('dark', v3Persisted)
  const state = () => migrated.store.getState()
  assert.equal(state().bezel, 18)
  assert.equal(state().strength, 1.1)
  assert.equal(state().blur, 6)
  assert.equal(state().tint, 35)
  assert.equal(state().ior, migrated.defaults.ior)
  assert.equal(state().profile, migrated.defaults.profile)
  assert.equal('falloff' in state(), false, '旧 falloff 字段不应继续保留在状态中')

  state().set({ ior: 1.75, profile: 'lip' })
  assert.equal(state().ior, 1.75)
  assert.equal(state().profile, 'lip')

  const persisted = JSON.parse(migrated.data.get('suwayomi-web.glass.demo'))
  assert.equal(persisted.version, 4)
  const reloaded = glassFixture('dark', persisted).store.getState()
  assert.equal(reloaded.ior, 1.75)
  assert.equal(reloaded.profile, 'lip')
})

test('玻璃调参 0.5.0：补齐 c2-squircle、镜缘环境反射与 Cauchy 阿贝数，兼容旧 v4 存储并防双重色散', () => {
  const { store, defaults, data, module } = glassFixture('dark')
  assert.ok(module.GLASS_PROFILES.includes('c2-squircle'))
  assert.equal(defaults.rimReflection, 0.3)
  assert.equal(defaults.abbeNumber, 0)
  assert.equal(module.PRISM_GLASS_DEFAULTS.rimReflection, 0.3)
  assert.equal(module.PRISM_GLASS_DEFAULTS.abbeNumber, 0)

  // resolveGlassDispersion：线性模式只传 dispersion，物理模式只传 abbeNumber 且不丢失原 dispersion
  assert.deepEqual({ ...module.resolveGlassDispersion({ dispersion: 8, abbeNumber: 0 }) }, { dispersion: 8, abbeNumber: 0 })
  assert.deepEqual({ ...module.resolveGlassDispersion({ dispersion: 8, abbeNumber: 24 }) }, { dispersion: 0, abbeNumber: 24 })

  // 既有 v4 数据缺少 rimReflection / abbeNumber 时平滑补齐默认值，非法值被钳位
  const v4Legacy = {
    version: 4,
    state: {
      preset: 'clear',
      presets: {
        clear: {
          dark: { bezel: 22, strength: 1.2, ior: 1.55, profile: 'c2-squircle', dispersion: 6, blur: 4, denseBlur: 6, tint: 25, denseTint: 30, saturate: 1.7 },
          light: { bezel: 22, strength: 1.2, ior: 1.55, profile: 'squircle', dispersion: 6, rimReflection: 2.5, abbeNumber: 5, blur: 4, denseBlur: 6, tint: 50, denseTint: 50, saturate: 1.7 },
        },
        prism: {
          dark: { bezel: 20, strength: 1.5, ior: 1.65, profile: 'squircle', dispersion: 0, rimReflection: -0.4, abbeNumber: 120, blur: 3, denseBlur: 12, tint: 40, denseTint: 40, saturate: 1.75 },
          light: { bezel: 20, strength: 1.5, ior: 1.65, profile: 'squircle', dispersion: 0, abbeNumber: -10, blur: 3, denseBlur: 12, tint: 55, denseTint: 55, saturate: 2.0 },
        },
      },
    },
  }
  const loaded = glassFixture('dark', v4Legacy).store
  assert.equal(loaded.getState().profile, 'c2-squircle')
  assert.equal(loaded.getState().rimReflection, 0.3)
  assert.equal(loaded.getState().abbeNumber, 0)
  loaded.getState().setTheme('light')
  assert.equal(loaded.getState().rimReflection, 1)
  assert.equal(loaded.getState().abbeNumber, module.ABBE_NUMBER_RANGE.min)
  loaded.getState().setPreset('prism')
  assert.equal(loaded.getState().abbeNumber, 0)
  loaded.getState().setTheme('dark')
  assert.equal(loaded.getState().rimReflection, 0)
  assert.equal(loaded.getState().abbeNumber, module.ABBE_NUMBER_RANGE.max)

  // 修改与持久化
  store.getState().set({ profile: 'c2-squircle', rimReflection: 0.45, abbeNumber: 28 })
  const persisted = JSON.parse(data.get('suwayomi-web.glass.demo'))
  const reloaded = glassFixture('dark', persisted).store.getState()
  assert.equal(reloaded.profile, 'c2-squircle')
  assert.equal(reloaded.rimReflection, 0.45)
  assert.equal(reloaded.abbeNumber, 28)
  assert.equal(reloaded.dispersion, defaults.dispersion)

  const tunerSrc = read('src/components/settings/GlassTuner.tsx')
  assert.match(tunerSrc, /profileC2Squircle/)
  assert.match(tunerSrc, /dispersionCauchy/)
  for (const locale of ['zh-CN', 'en']) {
    const misc = read(`src/i18n/${locale}/misc.ts`)
    for (const key of ['profileC2Squircle:', 'dispersionMode:', 'dispersionLinear:', 'dispersionCauchy:', 'abbeNumber:', 'rimReflection:']) {
      assert.ok(misc.includes(key), `${locale}/misc.ts 缺少 ${key}`)
    }
  }
})
