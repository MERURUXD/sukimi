import { createContext } from 'react'

/** 动态背景关闭三通道色散以减少位移开销（保留镜缘环境反射）；全程运动的放映层用 suspend 暂停折射。 */
export const MovingGlassBackdrop = createContext<boolean | 'suspend'>(false)
