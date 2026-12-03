/**
 * action_process 動作代碼 → 叉車動畫的每一格畫面（純函式，不依賴 React / Vite，
 * scripts/check-forklift-combos.ts 會用它檢查所有動作組合）。
 * 動作可以同時進行，例如 ["F", "fork_height", "clamp"]，代碼對照 src/ros/types.ts MissionFeedback 上方註解。
 */
import { SPIN3D } from './spin3dMeta.ts'

/** 移動類動作 → 動畫方向。圖上枒杈朝右：forward = 往車頭（左），backward = 往枒杈（右） */
export const MOVE_DIRECTION: Record<string, 'forward' | 'backward'> = {
  F: 'forward',
  B: 'backward',
  // 盲走：枒杈插進棧板，往枒杈方向
  blind_fork: 'backward',
  straight_backward: 'backward',
}

/** 不顯示、不做動畫的動作 */
export const IGNORED_ACTIONS = new Set(['wait'])

/** 側視圖裡各自有一層圖的動作 */
export const LAYER_ACTIONS = [
  'fork_height',
  'tilt',
  'clamp',
  'baffle',
  'pallet_detection',
  'shelf_detection',
  'charge',
] as const

/** 有對應動畫的動作 */
export const KNOWN_ACTIONS = new Set<string>([...Object.keys(MOVE_DIRECTION), 'spin', ...LAYER_ACTIONS])

/** 所有後端會送的動作代碼（含忽略的） */
export const ALL_ACTIONS = [...KNOWN_ACTIONS, ...IGNORED_ACTIONS]

/** 去掉忽略的動作（wait） */
export const visibleActions = (actions: readonly string[]) => actions.filter((a) => !IGNORED_ACTIONS.has(a))

/** 清單中第一個移動動作的方向，沒有移動 = null */
export function moveDirection(actions: Iterable<string>) {
  for (const a of actions) if (MOVE_DIRECTION[a]) return MOVE_DIRECTION[a]
  return null
}

/** 每個動畫動作的格數與每格毫秒數（格數要跟 scripts/gen_forklift_sprites.py 產生的圖一致） */
export const TIMING = {
  fork_height: { n: 4, ms: 300 },
  tilt: { n: 3, ms: 350 },
  clamp: { n: 6, ms: 180 },
  pallet_detection: { n: 3, ms: 300 },
  shelf_detection: { n: 3, ms: 350 },
  baffle: { n: 4, ms: 250 },
  charge: { n: 2, ms: 500 },
  spin: { n: 8, ms: 350 },
} as const

/** 來回播：0,1,2,…,n-1,n-2,…,1 */
export function pingpong(step: number, n: number) {
  if (n < 2) return 0
  const period = 2 * n - 2
  const i = step % period
  return i < n ? i : period - i
}
const at = (ms: number, interval: number) => Math.floor(ms / interval)
const bounce = (ms: number, key: keyof typeof TIMING) => pingpong(at(ms, TIMING[key].ms), TIMING[key].n)
const loop = (ms: number, key: keyof typeof TIMING) => at(ms, TIMING[key].ms) % TIMING[key].n

/**
 * 某一刻的畫面：
 *   still   沒有可動畫的動作 → 靜態 45° 圖
 *   side    側視圖分層疊圖（assets/forklift，scripts/gen_forklift_sprites.py 產生）
 *   spin3d  有自旋：立體圖 8 個角度輪播，牙叉 / 夾具 / 擋板等零件照樣動
 *           （assets/spin3d，scripts/gen_forklift_spin3d.py 產生）
 */
export interface Frame {
  kind: 'still' | 'side' | 'spin3d'
  /** 移動方向（前後晃 + 地面虛線 + 終點），沒有移動 = null */
  dir: 'forward' | 'backward' | null
  /** 要疊的圖層（由下到上）：src = <資料夾>/<檔名>，lift = 往上移幾格（只有 spin3d 會用到） */
  layers: { src: string; lift: number }[]
}

export function frameFor(actions: Iterable<string>, ms: number): Frame {
  const active = new Set([...actions].filter((a) => KNOWN_ACTIONS.has(a)))
  const has = (a: string) => active.has(a)
  const dir = moveDirection(active)
  if (active.size === 0) return { kind: 'still', dir: null, layers: [] }

  const level = has('fork_height') ? bounce(ms, 'fork_height') : 0
  const tilt = has('tilt') ? bounce(ms, 'tilt') : 0
  const clamp = bounce(ms, 'clamp')
  const baffle = loop(ms, 'baffle')

  if (has('spin')) {
    const a = loop(ms, 'spin')
    const lift = SPIN3D.levelLift[level]
    const parts: Record<string, { src: string; lift: number } | null> = {
      body: { src: `spin3d/body_a${a}`, lift: 0 },
      fork: { src: `spin3d/fork_a${a}_h${level}_t${tilt}`, lift: 0 },
      clampm: has('clamp') ? { src: `spin3d/clampm_a${a}`, lift } : null,
      clampb: has('clamp') ? { src: `spin3d/clampb_a${a}`, lift: lift + SPIN3D.clampLift[clamp] } : null,
      baffle: has('baffle') ? { src: `spin3d/baffle_a${a}_${baffle}`, lift } : null,
    }
    const layers = SPIN3D.order[a].flatMap((p) => parts[p] ?? [])
    // 不跟著轉的圖示：充電閃電、棧板 / 貨架掃描
    if (has('charge')) layers.push({ src: `spin3d/charge_${loop(ms, 'charge')}`, lift: 0 })
    if (has('pallet_detection')) layers.push({ src: `spin3d/pallet_${bounce(ms, 'pallet_detection')}`, lift: 0 })
    if (has('shelf_detection')) layers.push({ src: `spin3d/shelf_${bounce(ms, 'shelf_detection')}`, lift: 0 })
    return { kind: 'spin3d', dir, layers }
  }

  const names = ['body', `fork_h${level}_t${tilt}`]
  if (has('clamp')) names.push(`clamp_h${level}_c${clamp}`)
  // 擋板疊在貨箱前面，同時夾貨時才看得到
  if (has('baffle')) names.push(`baffle_h${level}_${baffle}`)
  if (has('pallet_detection')) names.push(`pallet_h${level}_${bounce(ms, 'pallet_detection')}`)
  if (has('shelf_detection')) names.push(`shelf_h${level}_${bounce(ms, 'shelf_detection')}`)
  if (has('charge')) names.push(`charge_${loop(ms, 'charge')}`)
  names.push('front')
  return { kind: 'side', dir, layers: names.map((n) => ({ src: `forklift/${n}`, lift: 0 })) }
}
