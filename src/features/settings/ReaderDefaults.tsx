import { useMutation, useQuery } from '@apollo/client/react'
import { useState } from 'react'
import { useAuth } from '@/api/auth'
import { confirm } from '@/components/ui/Confirm'
import { toast, toastError } from '@/components/ui/toast'
import { ClearReaderMeta, ReaderMetaIndex } from '@/features/reader/queries'
import { enhanceSupported } from '@/features/reader/enhance'
import { DEVICE_LABEL, READER_META_PREFIX, hasReaderMeta } from '@/features/reader/remote'
import { BGS, DEFAULTS, FITS, MODES, TAP_ZONES, deviceKind, settleReaderWrites, uncacheReaderMeta, useMigrateReaderPrefs, useReaderStore } from '@/features/reader/settings'
import { wakeLockSupported } from '@/features/reader/wakeLock'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { Row, Section, Switch } from './parts'
import { ThumbPicker, FitThumb, ModeThumb, TapThumb } from './thumbs'
import { t } from '@/i18n'

/** 「按漫画记住」开启时，单部漫画的模式 / 方向 / 缩放覆盖全局默认值。 */
export function ReaderDefaults() {
  const stored = useReaderStore((s) => s.defaults)
  const d = { ...DEFAULTS, ...stored }
  const set = useReaderStore((s) => s.setDefaults)
  const remember = useReaderStore((s) => s.rememberPerManga)
  const setRemember = useReaderStore((s) => s.setRemember)
  const perDevice = useReaderStore((s) => s.perDevice)
  const setPerDevice = useReaderStore((s) => s.setPerDevice)
  const device = DEVICE_LABEL[deviceKind()]
  const legacy = useReaderStore((s) => s.perManga)
  const clearLegacy = useReaderStore((s) => s.clearPerManga)
  useMigrateReaderPrefs()
  // 按漫画的设置存在服务端元数据里；统计时把还没补传的旧设置也算上
  const index = useQuery(ReaderMetaIndex, { fetchPolicy: 'cache-and-network' })
  const [clearRemote] = useMutation(ClearReaderMeta)
  const [clearing, setClearing] = useState(false)
  const remote = index.data?.mangas.nodes.filter((m) => hasReaderMeta(m.meta)).map((m) => m.id) ?? []
  const perMangaCount = new Set([...remote, ...Object.keys(legacy).map(Number)]).size

  const clear = async () => {
    const ok = await confirm({
      title: t('cfg.reader.clearTitle'),
      body: t('cfg.reader.clearBody', { count: perMangaCount, n: perMangaCount }),
      ok: t('cfg.reader.clearOk'),
    })
    if (!ok) return
    setClearing(true)
    // 等待期间换了账号：这次清除属于上一个账号，不能再用新账号的令牌删除，也不能清新账号的存档
    const userId = useAuth.getState().user?.id
    const same = () => useAuth.getState().user?.id === userId
    try {
      // 先等补传和排着的保存结束，再向服务端取最新名单，刚写上去的也一起删掉
      await settleReaderWrites()
      if (!same()) return
      const { data } = await index.refetch()
      if (!same()) return
      const ids = data?.mangas.nodes.filter((m) => hasReaderMeta(m.meta)).map((m) => m.id) ?? []
      if (ids.length) {
        await clearRemote({ variables: { ids, prefixes: [READER_META_PREFIX] }, update: (cache) => same() && uncacheReaderMeta(cache, ids) })
      }
      if (same()) clearLegacy()
      toast(t('cfg.reader.cleared'))
    } catch (e) {
      toastError(t('cfg.reader.clearFailed'), e)
    } finally {
      setClearing(false)
    }
  }

  return (
    <>
      <Section title={t('cfg.reader.way')} desc={t('cfg.reader.wayDesc')} help={t('cfg.reader.wayHelp')}>
        <Row label={t('reader.panel.mode')} stack>
          <ThumbPicker label={t('reader.panel.mode')} items={MODES.map((m) => ({ ...m, thumb: <ModeThumb mode={m.value} /> }))} value={d.mode} onChange={(mode) => set({ mode })} />
        </Row>
        <Row label={t('reader.panel.dir')} hint={t('cfg.reader.dirHint')} stack>
          <ThumbPicker
            compact
            label={t('reader.panel.dir')}
            items={[
              { value: 'rtl', label: t('cfg.reader.rtl'), icon: <ArrowLeft className="size-4 flex-none" strokeWidth={1.8} /> },
              { value: 'ltr', label: t('cfg.reader.ltr'), icon: <ArrowRight className="size-4 flex-none" strokeWidth={1.8} /> },
            ]}
            value={d.dir}
            onChange={(dir) => set({ dir })}
          />
        </Row>
        <Row label={t('reader.panel.fit')} stack>
          <ThumbPicker label={t('reader.panel.fit')} items={FITS.map((f) => ({ ...f, thumb: <FitThumb fit={f.value} /> }))} value={d.fit} onChange={(fit) => set({ fit })} />
        </Row>
        <Row label={t('reader.panel.tapZones')} hint={TAP_ZONES.find((z) => z.value === d.tapZones)?.hint} stack>
          <ThumbPicker label={t('reader.panel.tapZones')} items={TAP_ZONES.map((z) => ({ ...z, thumb: <TapThumb zones={z.value} /> }))} value={d.tapZones} onChange={(tapZones) => set({ tapZones })} />
        </Row>
        <Row label={t('reader.panel.autoNext')}>
          <Switch on={d.autoNext} onChange={(autoNext) => set({ autoNext })} label={t('reader.panel.autoNext')} />
        </Row>
      </Section>

      <Section title={t('cfg.reader.page')}>
        <Row label={t('reader.panel.background')} stack>
          <ThumbPicker
            compact
            label={t('reader.panel.background')}
            items={BGS.map((b) => ({ ...b, icon: <span className="size-4 flex-none rounded-full shadow-[inset_0_0_0_1px_var(--line)]" style={{ background: b.color }} /> }))}
            value={d.bg}
            onChange={(bg) => set({ bg })}
          />
        </Row>
        <Row label={t('reader.panel.preloadCount')}>
          <div className="flex items-center gap-1 rounded-full bg-accent-soft p-[3px]">
            <button type="button" className="size-9 rounded-full text-lg font-semibold hover:bg-g-hi" onClick={() => set({ preload: Math.max(1, d.preload - 1) })} aria-label={t('reader.panel.preloadDec')}>
              −
            </button>
            <span className="w-7 text-center font-bold num">{d.preload}</span>
            <button type="button" className="size-9 rounded-full text-lg font-semibold hover:bg-g-hi" onClick={() => set({ preload: Math.min(10, d.preload + 1) })} aria-label={t('reader.panel.preloadInc')}>
              +
            </button>
          </div>
        </Row>
        <Row label={t('reader.panel.offsetFirst')}>
          <Switch on={d.offsetFirst} onChange={(offsetFirst) => set({ offsetFirst })} label={t('reader.panel.offsetFirst')} />
        </Row>
        <Row label={t('reader.panel.keepAwake')} warn={wakeLockSupported() ? undefined : t('cfg.reader.keepAwakeWarn')}>
          <Switch on={d.keepAwake} onChange={(keepAwake) => set({ keepAwake })} label={t('reader.panel.keepAwake')} />
        </Row>
        <Row label={t('reader.panel.crop')} hint={t('cfg.reader.cropHint')}>
          <Switch on={d.crop} onChange={(crop) => set({ crop })} label={t('reader.panel.crop')} />
        </Row>
        <Row label={t('cfg.reader.split')} hint={t('cfg.reader.splitHint')}>
          <Switch on={d.split} onChange={(split) => set({ split })} label={t('cfg.reader.split')} />
        </Row>
        <Row label={t('reader.panel.enhance')} hint={t('cfg.reader.enhanceHint')} warn={d.enhance && !enhanceSupported() ? t('cfg.reader.enhanceWarn') : undefined}>
          <Switch on={d.enhance} onChange={(enhance) => set({ enhance })} label={t('reader.panel.enhance')} />
        </Row>
      </Section>

      <Section title={t('cfg.reader.remember')} desc={t('cfg.reader.rememberDesc')}>
        <Row
          label={t('reader.panel.rememberManga')}
          hint={perMangaCount ? t('cfg.reader.rememberCount', { count: perMangaCount, n: perMangaCount }) : t('cfg.reader.rememberNone')}
        >
          <div className="flex items-center gap-3">
            {perMangaCount > 0 && (
              <button
                type="button"
                className="gbtn plain min-h-9 rounded-full px-3.5 text-[13px]"
                disabled={clearing}
                onClick={clear}
              >
                {t('cfg.reader.clearOk')}
              </button>
            )}
            <Switch on={remember} onChange={setRemember} label={t('reader.panel.rememberManga')} />
          </div>
        </Row>
        {remember && (
          <Row
            label={t('reader.panel.deviceOnly', { device })}
            hint={t('cfg.reader.deviceHint', { device })}
            help={t('cfg.reader.deviceHelp')}
          >
            <Switch on={perDevice} onChange={setPerDevice} label={t('reader.panel.deviceOnly', { device })} />
          </Row>
        )}
      </Section>
    </>
  )
}
