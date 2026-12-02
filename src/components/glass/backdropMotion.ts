import { useSyncExternalStore } from 'react'

/**
 * 追踪页面是否正处于滚动或封面飞行换页中：
 * 仅由真正开启了三通道色散的悬浮折射玻璃订阅，运动期间临时降载为单次主位移
 * （保留镜缘环境反射与折射形变，不触发父级或页面重渲染）。
 * 只用防抖定时器收尾，不绑 scrollend：鼠标滚轮每格之间都会触发 scrollend，
 * 立刻恢复会在连续滚动时反复拆装 SVG 滤镜节点。
 */
const SCROLL_IDLE_MS = 220

let scrolling = false
let transitions = 0
let idleTimer: number | undefined
const listeners = new Set<() => void>()

const snapshot = () => scrolling || transitions > 0

function emit() {
  for (const fn of listeners) fn()
}

function stopScrolling() {
  if (idleTimer !== undefined) {
    window.clearTimeout(idleTimer)
    idleTimer = undefined
  }
  if (!scrolling) return
  scrolling = false
  emit()
}

function onScroll() {
  if (!scrolling) {
    scrolling = true
    emit()
  }
  if (idleTimer !== undefined) window.clearTimeout(idleTimer)
  idleTimer = window.setTimeout(stopScrolling, SCROLL_IDLE_MS)
}

function subscribe(listener: () => void): () => void {
  const first = listeners.size === 0
  listeners.add(listener)
  if (first && typeof window !== 'undefined') {
    window.addEventListener('scroll', onScroll, { passive: true })
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('scroll', onScroll)
      if (idleTimer !== undefined) {
        window.clearTimeout(idleTimer)
        idleTimer = undefined
      }
      scrolling = false
    }
  }
}

const subscribeNoop = () => () => {}
const alwaysFalse = () => false

/** 换页封面飞行期间标记背景正在运动，返回释放函数（幂等）。 */
export function enterBackdropTransition(): () => void {
  const was = snapshot()
  transitions += 1
  if (!was && snapshot()) emit()
  let active = true
  return () => {
    if (!active) return
    active = false
    const prev = snapshot()
    transitions = Math.max(0, transitions - 1)
    if (prev && !snapshot()) emit()
  }
}

/** 仅在启用（悬浮且开启了色散的折射玻璃）时订阅，其余玻璃零开销。 */
export function useBackdropMotion(enabled: boolean): boolean {
  return useSyncExternalStore(enabled ? subscribe : subscribeNoop, enabled ? snapshot : alwaysFalse, alwaysFalse)
}
