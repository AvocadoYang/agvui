/**
 * 檢查叉車動畫的所有動作組合（action_process 的每個子集合 × 一段時間內的每一格）：
 *   1. 每個圖層檔案都存在（light / dark）
 *   2. 每個動作在畫面上都看得到：移動有方向、自旋有翻轉或旋轉圖、其他動作有自己的圖層
 *   3. 有動畫的動作真的會動（一段時間內出現不只一種畫面）
 *   4. 疊圖後每個圖層都露得出來：側視圖每一格都要；自旋時零件轉到車子後面被擋住是正常的，
 *      所以只要轉一圈中至少有一格看得到（升起的零件依 lift 往上移再算）
 *
 *   npm run check:forklift          # Node 22.18+（直接跑 TypeScript）
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import {
  ALL_ACTIONS,
  frameFor,
  IGNORED_ACTIONS,
  LAYER_ACTIONS,
  MOVE_DIRECTION,
  type Frame,
} from '../src/pages/VehicleInfo/actions.ts'
import { SPIN3D } from '../src/pages/VehicleInfo/spin3dMeta.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const THEMES = ['light', 'dark'] as const
const SAMPLE_MS = 50
const DURATION_MS = 4200 // 涵蓋所有動作至少一輪來回

/* ---------- PNG → 不透明像素的 bitset（只支援產生器輸出的 8-bit RGBA） ---------- */
interface Mask {
  w: number
  h: number
  /** 每列 words 個 32-bit，第 x 個像素在 bits[y * words + (x >> 5)] 的第 (x & 31) 位 */
  words: number
  bits: Uint32Array
}
const masks = new Map<string, Mask>()

/** src = <資料夾>/<檔名>；遮罩只看形狀，light / dark 一樣，用 light 算 */
function readMask(src: string): Mask {
  const cached = masks.get(src)
  if (cached) return cached
  const [folder, name] = src.split('/')
  const buf = readFileSync(resolve(ROOT, 'src/assets', folder, 'light', `${name}.png`))
  let pos = 8
  let w = 0
  let h = 0
  const idat: Buffer[] = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0)
      h = data.readUInt32BE(4)
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error(`${src}: 只支援 8-bit RGBA、非交錯 PNG`)
    } else if (type === 'IDAT') idat.push(data)
    pos += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w * 4
  const px = new Uint8Array(h * stride)
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[y * stride + x - 4] : 0
      const b = y > 0 ? px[(y - 1) * stride + x] : 0
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      px[y * stride + x] = v & 0xff
    }
  }
  const words = Math.ceil(w / 32)
  const bits = new Uint32Array(words * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) if (px[y * stride + x * 4 + 3] > 0) bits[y * words + (x >> 5)] |= 1 << (x & 31)
  const mask = { w, h, words, bits }
  masks.set(src, mask)
  return mask
}

/** 升 lift 格 = 往上移幾列像素 */
const liftRows = (src: string, lift: number) => (lift ? Math.round((lift * SPIN3D.liftPercent * readMask(src).h) / 100) : 0)

/** 疊好之後每個圖層有沒有露出來（由上往下累積遮擋） */
const stackCache = new Map<string, boolean[]>()
function layersVisible(layers: Frame['layers']) {
  const key = layers.map((l) => `${l.src}@${l.lift}`).join(',')
  const cached = stackCache.get(key)
  if (cached) return cached
  const { h, words } = readMask(layers[0].src)
  const covered = new Uint32Array(h * words)
  const result = new Array<boolean>(layers.length).fill(false)
  for (let k = layers.length - 1; k >= 0; k--) {
    const m = readMask(layers[k].src)
    const shift = liftRows(layers[k].src, layers[k].lift)
    let seen = false
    for (let y = 0; y < m.h; y++) {
      const ty = y - shift // 畫面上的列；移出上緣的部分仍然看得到，但不會蓋住別人
      for (let i = 0; i < words; i++) {
        const v = m.bits[y * words + i]
        if (!v) continue
        if (ty < 0) {
          seen = true
          continue
        }
        if (v & ~covered[ty * words + i]) seen = true
        covered[ty * words + i] |= v
      }
    }
    result[k] = seen
  }
  stackCache.set(key, result)
  return result
}

/* ---------- 檢查 ---------- */
const errors: string[] = []
const fail = (combo: string[], msg: string) => {
  if (errors.length < 50) errors.push(`[${combo.join('+') || '(空)'}] ${msg}`)
}
/** forklift/clamp_h0_c1 → clamp；spin3d/clampm_a3 → clampm */
const layerKind = (src: string) => src.split('/')[1].split('_')[0]
// 每個有圖層的動作 → 圖層種類開頭（spin3d 的夾具分成 clampm 門架 + clampb 夾臂）
const KIND: Record<string, string> = {
  fork_height: 'fork',
  tilt: 'fork',
  clamp: 'clamp',
  baffle: 'baffle',
  pallet_detection: 'pallet',
  shelf_detection: 'shelf',
  charge: 'charge',
}
const ofAction = (a: string) => (l: Frame['layers'][number]) => layerKind(l.src).startsWith(KIND[a])

const actions = [...ALL_ACTIONS]
let combos = 0
let frames = 0
const checkedFiles = new Set<string>()

for (let bits = 0; bits < 1 << actions.length; bits++) {
  const combo = actions.filter((_, i) => bits & (1 << i))
  combos++
  const visible = combo.filter((a) => !IGNORED_ACTIONS.has(a))
  const samples: Frame[] = []
  for (let ms = 0; ms <= DURATION_MS; ms += SAMPLE_MS) samples.push(frameFor(combo, ms))
  frames += samples.length

  const first = samples[0]
  if (visible.length === 0) {
    if (first.kind !== 'still') fail(combo, `只有忽略的動作，應該是靜態圖，卻是 ${first.kind}`)
    continue
  }

  // 移動
  const moves = visible.filter((a) => MOVE_DIRECTION[a])
  if (moves.length && samples.some((f) => f.dir !== MOVE_DIRECTION[moves[0]])) fail(combo, '移動方向不對或沒有移動')
  if (!moves.length && samples.some((f) => f.dir)) fail(combo, '沒有移動動作卻有移動動畫')

  // 自旋：一定是立體圖，而且角度會轉
  const spinning = visible.includes('spin')
  const expectKind = spinning ? 'spin3d' : 'side'
  if (samples.some((f) => f.kind !== expectKind)) fail(combo, `應該用 ${expectKind}，卻出現 ${samples.find((f) => f.kind !== expectKind)!.kind}`)
  if (spinning) {
    const angles = new Set(samples.map((f) => f.layers.find((l) => layerKind(l.src) === 'body')?.src))
    if (angles.size < SPIN3D.angles) fail(combo, `自旋只轉到 ${angles.size} 個角度`)
  }

  // 其他有圖層的動作：每一格都要有自己的圖層，而且一段時間內會變化（去掉角度 _a 再比，才不會把旋轉當成動畫）
  const layered = visible.filter((a) => a in KIND)
  for (const a of layered) {
    const sigs = samples.map((f) => f.layers.filter(ofAction(a)))
    if (sigs.some((ls) => ls.length === 0)) {
      fail(combo, `${a} 沒有圖層`)
      continue
    }
    // fork_height 看高度（h 或 lift）、tilt 看傾角 t；其他看圖層名稱 + 升高量
    const sig = (ls: Frame['layers']) =>
      ls
        .map((l) =>
          a === 'tilt'
            ? l.src.match(/_t(\d)/)?.[1]
            : `${l.src.replace(/_a\d/, '').replace(a === 'fork_height' ? /_t\d/ : /_h\d/, '')}@${a === 'fork_height' || a === 'clamp' ? l.lift : ''}`,
        )
        .join(',')
    if (new Set(sigs.map(sig)).size < 2) fail(combo, `${a} 沒有動畫（一直是同一格）`)
  }

  // 圖層：側視圖 body 在最下、front 在最上；同種圖層只有一層；檔案存在；露得出來
  const seenKinds = new Set<string>()
  const allKinds = new Set<string>()
  for (const f of samples) {
    const srcs = f.layers.map((l) => l.src)
    if (f.kind === 'side' && (layerKind(srcs[0]) !== 'body' || layerKind(srcs.at(-1)!) !== 'front'))
      fail(combo, `圖層順序不對：${srcs.join(', ')}`)
    if (new Set(srcs.map(layerKind)).size !== srcs.length) fail(combo, `重複的圖層：${srcs.join(', ')}`)
    for (const src of srcs) {
      if (checkedFiles.has(src)) continue
      checkedFiles.add(src)
      const [folder, name] = src.split('/')
      for (const theme of THEMES)
        if (!existsSync(resolve(ROOT, 'src/assets', folder, theme, `${name}.png`))) fail(combo, `缺少圖檔 ${folder}/${theme}/${name}.png`)
    }
    const shown = layersVisible(f.layers)
    f.layers.forEach((l, k) => {
      allKinds.add(layerKind(l.src))
      if (shown[k]) seenKinds.add(layerKind(l.src))
      else if (f.kind === 'side') fail(combo, `${l.src} 被上面的圖層完全蓋住：${srcs.join(', ')}`)
    })
  }
  for (const k of allKinds) if (!seenKinds.has(k)) fail(combo, `${k} 轉一圈都被擋住`)
}

console.log(
  `檢查 ${combos} 種動作組合（${actions.length} 個代碼：${actions.join(', ')}）、` +
    `${frames} 格畫面（${stackCache.size} 種不同疊圖）、${checkedFiles.size} 個圖層 × ${THEMES.length} 個主題`,
)
console.log(`有圖層的動作：${LAYER_ACTIONS.join(', ')}`)
if (errors.length) {
  console.error(`\n✗ ${errors.length >= 50 ? '至少 ' : ''}${errors.length} 個問題：`)
  for (const e of errors) console.error('  ' + e)
  process.exit(1)
}
console.log('✓ 全部組合都正常')
