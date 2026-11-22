import { useEffect, useState, type ReactNode } from 'react'
import { ConfigProvider } from 'antd'
/** CSS减弱动效时同步antd运动状态，避免浮层停在入场的透明／缩放起点。 */
export default function ReducedMotionProvider({ children }: { children: ReactNode }) {
  const [reduced, setReduced] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  )
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!media) return
    const change = () => setReduced(media.matches)
    media.addEventListener?.('change', change)
    return () => media.removeEventListener?.('change', change)
  }, [])
  return <ConfigProvider theme={{ token: { motion: !reduced } }}>{children}</ConfigProvider>
}
