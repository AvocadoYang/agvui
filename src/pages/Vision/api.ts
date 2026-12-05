import { useCallback, useEffect, useRef, useState } from 'react'

/** 後端 server/vision.py 的 API（開發時由 vite proxy 轉到 agvui-server） */
export const VISION_API = '/api/vision'

export interface VisionStatus {
  display: string
  windowTitle: string
  ffmpeg: boolean
  xwininfo: boolean
  window: { id: string; x: number; y: number; width: number; height: number; viewable: boolean } | null
  capture: {
    running: boolean
    mode: 'window' | 'region' | null
    viewers: number
    fps: number
    targetFps: number
    lastFrameTime: number | null
    lastError: string | null
  }
  results: { dir: string | null; available: boolean }
}

export type ImageKind =
  | 'pose_overlay'
  | 'mode2_result'
  | 'mode3_detection'
  | 'yolo_detection'
  | 'block_centers'
  | 'depth'
  | 'rgb'
  | 'other'

export interface ResultImage {
  /** 相對於該筆結果資料夾，例如 accum_01/accum_01_03_yolo_detection.png */
  path: string
  kind: ImageKind
}

/** qmm 寫的 result.json（只有 mode1 有） */
export interface PoseResult {
  timestamp?: string
  success?: boolean
  block_filter_success?: boolean
  pallet_width_success?: boolean
  pose_6d?: { x: number; y: number; z: number; rx: number; ry: number; rz: number }
  pallet_size_data?: { estimated_width: number; estimated_height: number }
}

export type ResultMode = 'mode1' | 'mode2' | 'mode3' | 'unknown'

export interface ResultItem {
  id: string
  time: string | null
  mode: ResultMode
  mainImage: string | null
  images: ResultImage[]
  result: PoseResult | null
  /** 只有 /results/{id} 才有：多幀累積的子資料夾 */
  groups?: { name: string; images: ResultImage[] }[]
}

export interface ResultList {
  total: number
  offset: number
  items: ResultItem[]
  latest: ResultItem | null
}

export const streamUrl = (nonce: number) => `${VISION_API}/stream.mjpg?n=${nonce}`
export const snapshotUrl = () => `${VISION_API}/snapshot.jpg?t=${Date.now()}`

export function fileUrl(id: string, path: string) {
  return `${VISION_API}/files/${encodeURIComponent(id)}/${path.split('/').map(encodeURIComponent).join('/')}`
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, cache: 'no-store' })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { detail?: string }
      if (body.detail) detail = body.detail
    } catch {
      // 不是 JSON（例如 dev 時後端沒開）
    }
    throw new Error(detail)
  }
  return (await res.json()) as T
}

export const fetchResult = (id: string, signal?: AbortSignal) =>
  getJson<ResultItem>(`${VISION_API}/results/${encodeURIComponent(id)}`, signal)

/**
 * 定時輪詢一個 JSON API；url 為 null 時暫停。
 * 分頁切到背景時不輪詢，切回來立刻更新。
 */
export function usePolling<T>(url: string | null, intervalMs: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const urlRef = useRef(url)

  const load = useCallback(async (target: string, signal?: AbortSignal) => {
    setLoading(true)
    try {
      const next = await getJson<T>(target, signal)
      if (urlRef.current === target) {
        setData(next)
        setError(null)
      }
    } catch (e) {
      if (!signal?.aborted && urlRef.current === target) setError((e as Error).message)
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    urlRef.current = url
    if (!url) return
    const ctrl = new AbortController()
    const tick = () => {
      if (!document.hidden) void load(url, ctrl.signal)
    }
    tick()
    const timer = window.setInterval(tick, intervalMs)
    document.addEventListener('visibilitychange', tick)
    return () => {
      ctrl.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [url, intervalMs, load])

  const refresh = useCallback(() => {
    if (urlRef.current) void load(urlRef.current)
  }, [load])

  return { data, error, loading, refresh }
}

/** 分頁是否在前景（背景時暫停影像串流，ffmpeg 沒人看就會自動停） */
export function usePageVisible() {
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const onChange = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])
  return visible
}
