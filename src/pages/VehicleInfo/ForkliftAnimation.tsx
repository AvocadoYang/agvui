import { useEffect, useState } from 'react'
import { Tooltip } from 'antd'
import { EnvironmentFilled } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { useThemeMode } from '../../hooks/useThemeMode'
import { frameFor, KNOWN_ACTIONS } from './actions'
import { SPIN3D } from './spin3dMeta'

/**
 * 車輛卡片上的叉車圖示，依 action_process 動作清單疊圖層 / 播動畫，動作可以同時進行。
 *
 * 側視圖由 assets/forklift 的分層圖疊成（scripts/gen_forklift_sprites.py 產生），每個動作只管自己那層：
 *   F / B / blind_fork / straight_backward   整台前後晃 + 地面虛線流動（前進往左、其餘往右）
 *   fork_height        牙叉台車升降 4 段來回
 *   tilt               牙叉傾角 3 段來回
 *   clamp              夾具門架 + 貨箱，夾臂 6 段來回
 *   pallet_detection   地上棧板 + 掃描光束，右上角另有相機徽章（快門閃 + 錄影紅點 + 外擴光環）
 *   shelf_detection    右側貨架 + 掃描光束
 *   baffle             牙叉上的擋板前後滑動
 *   charge             車頂閃電閃爍
 *   spin               改用立體圖（assets/spin3d）8 個角度輪播，牙叉 / 夾具 / 擋板等零件照樣動，
 *                      充電、棧板 / 貨架偵測改成上方不跟著轉的小圖示
 *   wait / 無任務       靜態 45° 圖（沒任務時微跳動）
 *   ROS / 資料沒進來    整個反灰
 *   移動中有終點        藍色座標立在車子前進方向的地板虛線上（前進在左、後退在右）
 *   error_info 有 warning      黃黑標誌 + 黃光
 *   定位異常 / 異常回饋      紅白標誌 + 紅光（優先）；設備斷線不會觸發
 *
 * 每組圖都有 light / dark 兩版，跟著主題切換。
 * 動作 → 圖層的對應在 actions.ts 的 frameFor()，所有組合可用 scripts/check-forklift-combos.ts 檢查。
 */

type Theme = 'light' | 'dark'

const STILL = import.meta.glob<string>('../../assets/spin/*_045.png', { eager: true, import: 'default' })
const LAYERS = import.meta.glob<string>(['../../assets/forklift/*/*.png', '../../assets/spin3d/*/*.png'], {
  eager: true,
  import: 'default',
})

/** 靜止時用 45° 斜角的那張 */
const still = (theme: Theme) => STILL[`../../assets/spin/kenmec_forklift_spin_${theme}_045.png`]
/** src = <資料夾>/<檔名>，例如 forklift/body、spin3d/fork_a1_h0_t0 */
const layer = (theme: Theme, src: string) => {
  const [folder, name] = src.split('/')
  return LAYERS[`../../assets/${folder}/${theme}/${name}.png`]
}

// 先把所有分層圖載進快取，切換圖層時才不會閃
if (typeof window !== 'undefined') {
  for (const src of Object.values(LAYERS)) new Image().src = src
}

const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const TICK_MS = 50

/** 有動畫時每 TICK_MS 更新一次經過時間；key 變了（換動作組合）就從 0 開始，key = null 表示不播 */
function useElapsed(key: string | null) {
  const [ms, setMs] = useState(0)
  useEffect(() => {
    if (key == null || reducedMotion) return
    const start = performance.now()
    const id = setInterval(() => setMs(performance.now() - start), TICK_MS)
    return () => {
      clearInterval(id)
      setMs(0)
    }
  }, [key])
  return ms
}

/** 相機徽章（pallet_detection）：鏡頭會閃、右上紅點閃爍 */
function CameraIcon() {
  return (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden focusable="false">
      <path d="M8.2 7 9.6 4.8a1 1 0 0 1 .85-.47h3.1a1 1 0 0 1 .85.47L15.8 7Z" fill="currentColor" />
      <rect x="3" y="6.6" width="18" height="13" rx="3" fill="currentColor" />
      <circle cx="12" cy="13.1" r="4.3" fill="var(--app-surface)" />
      <circle className="vc-camera-lens" cx="12" cy="13.1" r="2.6" fill="currentColor" />
      <circle cx="13.1" cy="12" r="0.85" fill="#fff" />
      <circle className="vc-camera-rec" cx="18" cy="9.2" r="1.15" fill="#ff4d4f" />
    </svg>
  )
}

export type AlertLevel = 'error' | 'warning'

/** 三角警示標誌：warning = 黃底黑框，error = 白底紅框 */
function WarningSign({ level }: { level: AlertLevel }) {
  const isError = level === 'error'
  return (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden focusable="false">
      <path
        d="M10.3 3.4a2 2 0 0 1 3.4 0l8.4 14.6A2 2 0 0 1 20.4 21H3.6a2 2 0 0 1-1.7-3L10.3 3.4Z"
        fill={isError ? '#fff' : '#ffc107'}
        stroke={isError ? '#e8132b' : '#111'}
        strokeWidth={isError ? 2.4 : 1.6}
        strokeLinejoin="round"
      />
      <rect x="10.9" y="8" width="2.2" height="7" rx="1.1" fill="#111" />
      <circle cx="12" cy="17.7" r="1.25" fill="#111" />
    </svg>
  )
}

interface Props {
  /** 目前同時執行中的動作（已去掉 wait） */
  actions: readonly string[]
  label?: string
  /** ROS 或資料沒進來：整個反灰、不播動畫 */
  offline?: boolean
  /** 已連線且沒有任務：靜態圖微跳動 */
  idle?: boolean
  /** 警示等級：error = 紅白標誌 + 紅光，warning = 黃黑標誌 + 黃光 */
  alertLevel?: AlertLevel | null
  /** 警示原因，滑過標誌時列出 */
  warnings?: string[]
  /** 移動中的終點（mission_status.end） */
  destination?: string | null
}

export function ForkliftAnimation({
  actions,
  label,
  offline = false,
  idle = false,
  alertLevel = null,
  warnings = [],
  destination,
}: Props) {
  const { t } = useTranslation()
  const { isDark } = useThemeMode()
  const theme: Theme = isDark ? 'dark' : 'light'

  const active = offline ? [] : actions.filter((a) => KNOWN_ACTIONS.has(a))
  // 換動作組合時從第一格重新播
  const ms = useElapsed(active.length ? [...active].sort().join('+') : null)
  const frame = frameFor(active, ms)
  const { kind, dir } = frame
  const detecting = active.includes('pallet_detection')

  let content
  if (kind === 'still') {
    content = <img src={still(theme)} alt="" />
  } else {
    content = (
      <span className={`vc-layers is-${kind}`}>
        {frame.layers.map(({ src, lift }) => (
          // key 用圖層種類（去掉角度、格數），換格時只換 src、不重建 img
          <img
            key={src.split('_')[0]}
            src={layer(theme, src)}
            alt=""
            style={lift ? { translate: `0 ${-lift * SPIN3D.liftPercent}%` } : undefined}
          />
        ))}
      </span>
    )
  }
  if (dir) content = <span className={`vc-move is-${dir}`}>{content}</span>

  const alert = alertLevel != null
  const classes = ['vc-avatar']
  if (offline) classes.push('is-offline')
  else if (idle && kind === 'still') classes.push('is-idle')
  if (alert) classes.push('is-alert', `is-${alertLevel}`)
  // 地板虛線畫在整個 avatar 底部，從車子一路延伸到終點
  if (dir) classes.push('is-moving', `is-${dir}`)

  // 終點只在移動動畫時顯示，放在前進方向那一側
  const target =
    dir && destination ? (
      <span className={`vc-target is-${dir}`} title={t('vehicle.card.destination', { end: destination })}>
        <span className="vc-target-name">{destination}</span>
        <EnvironmentFilled className="vc-target-pin" />
      </span>
    ) : null

  return (
    <div className={classes.join(' ')}>
      {target}
      <span className="vc-stage">
        {/* 發光放在外層，才不會跟跳動 / 前後晃的 transform 動畫互相蓋掉 */}
        <span className="vc-figure" role="img" aria-label={label}>
          {content}
        </span>
        {detecting && (
          <span className="vc-camera-badge" role="img" aria-label={t('mission.actions.pallet_detection')}>
            <CameraIcon />
          </span>
        )}
        {alertLevel && (
          <Tooltip
            title={
              <ul className="vc-alert-list">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            }
          >
            <span
              className="vc-alert-badge"
              role="button"
              tabIndex={0}
              aria-label={`${t('vehicle.card.alert')}：${warnings.join('、')}`}
            >
              <WarningSign level={alertLevel} />
            </span>
          </Tooltip>
        )}
      </span>
    </div>
  )
}
