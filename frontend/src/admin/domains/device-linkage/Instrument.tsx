import { useEffect, useRef } from 'react'
import type { Live } from './data'
function draw(canvas: HTMLCanvasElement | null, live: Live) {
  if (!canvas) return
  const c = canvas.getContext('2d'),
    w = canvas.width,
    h = canvas.height
  if (!c) return
  c.clearRect(0, 0, w, h)
  c.strokeStyle = '#38617a'
  c.lineWidth = 1
  for (let x = 12; x < w; x += 20) {
    c.beginPath()
    c.moveTo(x, 4)
    c.lineTo(x, h - 4)
    c.stroke()
  }
  for (let y = 10; y < h; y += 20) {
    c.beginPath()
    c.moveTo(4, y)
    c.lineTo(w - 4, y)
    c.stroke()
  }
  const neutral = live.plan.frozen || live.quality !== 'good' || live.state === 'fault'
  const color = neutral
    ? '#aabaC5'
    : live.state.startsWith('running') || live.profileKey === 'lane_indicator'
      ? '#9be4d1'
      : '#c0d3e6'
  c.save()
  c.translate(w / 2, h / 2)
  if (live.profileKey === 'jet_fan') {
    c.strokeStyle = '#b2cadb'
    c.lineWidth = 2
    c.beginPath()
    c.arc(0, 0, 37, 0, Math.PI * 2)
    c.stroke()
    c.beginPath()
    c.arc(0, 0, 31, 0, Math.PI * 2)
    c.stroke()
    c.fillStyle = color
    if (live.state === 'running_reverse') c.scale(-1, 1)
    for (let i = 0; i < 6; i++) {
      c.rotate(Math.PI / 3)
      c.beginPath()
      c.moveTo(5, -1)
      c.lineTo(24, -14)
      c.quadraticCurveTo(29, -9, 29, -2)
      c.lineTo(7, 6)
      c.closePath()
      c.fill()
    }
    c.fillStyle = '#173953'
    c.beginPath()
    c.arc(0, 0, 6, 0, Math.PI * 2)
    c.fill()
  } else {
    for (let i = 0; i < 2; i++) {
      const x = (i - 0.5) * 64
      c.strokeStyle = '#97aebe'
      c.strokeRect(x - 24, -23, 48, 43)
      c.font = 'bold 30px sans-serif'
      c.textAlign = 'center'
      const open =
        !neutral && (i === 0 ? ['forward', 'green_arrow'].includes(live.state) : live.state === 'reverse')
      const dark = neutral || live.state === 'off'
      c.fillStyle = dark ? '#9cb2bf' : open ? '#84e3b9' : '#ff9c98'
      c.fillText(dark ? '—' : open ? '↓' : '×', x, 10)
      c.font = '12px sans-serif'
      c.fillStyle = '#d9e7ef'
      c.fillText(i ? '背面' : '正面', x, 36)
    }
  }
  c.restore()
}
export default function Instrument({ live }: { live: Live }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    draw(ref.current, live)
  }, [live.plan.frozen, live.quality, live.state, live.profileKey])
  return <canvas className="instrument" width="200" height="95" ref={ref} aria-label="当前设备动作示意" />
}
