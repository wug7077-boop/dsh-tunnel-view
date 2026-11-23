import { Tag } from 'antd'
import type { buildPivotPreview } from '../modules/moduleContract'
import { MODULE_CAPABILITY_COLOR, MODULE_CAPABILITY_LABEL } from '../modules/moduleContract'

const BOX = 160

/**
 * 局部轴心预览（正视图投影；不依赖 WebGL，可在无渲染环境验证）。
 * pivot/axis 均以元模型局部坐标表达（设计 §4.2）。
 */
export function PivotPreviewSvg({ preview }: { preview: ReturnType<typeof buildPivotPreview> }) {
  const half = BOX / 2
  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
      <svg width={BOX} height={BOX} role="img" aria-label="局部轴心预览">
        <rect
          x={4}
          y={4}
          width={BOX - 8}
          height={BOX - 8}
          fill="var(--color-surface-raised)"
          stroke="var(--line)"
        />
        <line x1={4} y1={half} x2={BOX - 4} y2={half} stroke="var(--line)" />
        <line x1={half} y1={4} x2={half} y2={BOX - 4} stroke="var(--line)" />
        {preview.pivotPixel && (
          <circle
            cx={preview.pivotPixel[0]}
            cy={preview.pivotPixel[1]}
            r={4}
            fill="var(--color-info)"
          />
        )}
        {preview.pivotPixel && preview.axisPixel && (
          <line
            x1={preview.pivotPixel[0]}
            y1={preview.pivotPixel[1]}
            x2={preview.axisPixel[0]}
            y2={preview.axisPixel[1]}
            stroke="#fa541c"
            strokeWidth={2}
            markerEnd="url(#arrow)"
          />
        )}
        <defs>
          <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 z" fill="#fa541c" />
          </marker>
        </defs>
      </svg>
      <div style={{ fontSize: 12, lineHeight: 1.8 }}>
        <div>
          轴心（局部坐标）：
          {preview.pivotNormalized
            ? preview.pivotNormalized.map(n => n.toFixed(3)).join(', ')
            : '未设置'}
        </div>
        <div>
          轴向（单位化）：
          {preview.axisUnit ? preview.axisUnit.map(n => n.toFixed(3)).join(', ') : '未设置'}
        </div>
        <div>
          包围盒：{preview.size.map(n => n.toFixed(2)).join(' × ')}{' '}
          {preview.fromBounds ? '（真实）' : '（单位框）'}
        </div>
        <Tag color={MODULE_CAPABILITY_COLOR[preview.capability]}>
          {MODULE_CAPABILITY_LABEL[preview.capability]}
        </Tag>
        <div style={{ color: 'var(--muted)' }}>{preview.note}</div>
      </div>
    </div>
  )
}
