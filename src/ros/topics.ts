import type {
  ErrorInfo,
  IoInfo,
  MissionActionFeedback,
  MissionActionFeedbackMsg,
  MissionFeedback,
  MissionReadStatus,
  MissionWriteStatus,
  Odometry,
  RobotPose,
  StdBool,
  StdString,
  VehicleStatus,
} from './types'

/** 預設 rosbridge 位址：可用 VITE_ROSBRIDGE_URL 覆蓋，否則連到開網頁的那台主機的 9090 */
export const DEFAULT_ROSBRIDGE_URL: string =
  import.meta.env.VITE_ROSBRIDGE_URL ?? `ws://${window.location.hostname || 'localhost'}:9090`

export const DEFAULT_RECONNECT_DELAY_MS = 1000

/** 一個 topic 的完整描述：名稱、型別、以及把原始訊息轉成 UI 用資料的 parser */
export interface TopicDef<Raw, T> {
  name: string
  messageType: string
  parse: (raw: Raw) => T
  /**
   * rosbridge 端節流（ms），0 = 不節流。設了之後 rosbridge 只留最新一筆、照間隔送（queue_length 1），
   * 只適合「最新值就夠」的狀態 topic；feedback / result 這類一次性訊息不能設，落在間隔內的會被吃掉。
   */
  throttleRate?: number
  /** rosbridge 傳輸壓縮；數值陣列多的 topic 用 'cbor'，直接收二進位 typed array */
  compression?: 'none' | 'cbor'
}

/** 解析 std_msgs/String 裡的 JSON，壞掉的訊息回傳 undefined（略過，不覆蓋舊值） */
/**
 * action_process 是目前同時執行中的動作清單，例如 ["F", "fork_height", "clamp"]。
 * 清單裡的元素可能是字串，也可能是帶參數的物件 { fork_height: { is_define_height, height } }；
 * 舊格式的單一字串 / 物件也接受。統一轉成 { actions: 代碼陣列, params: 代碼 → 參數 }，
 * 避免 UI 對非字串呼叫 .trim() 而 crash。
 */
export function normalizeActionProcess(v: unknown): {
  actions: string[]
  params?: Record<string, Record<string, unknown>>
} {
  const actions: string[] = []
  const params: Record<string, Record<string, unknown>> = {}
  const add = (item: unknown) => {
    if (typeof item === 'string') {
      const code = item.trim()
      if (code) actions.push(code)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const [key, value] of Object.entries(item)) {
        const code = key.trim()
        if (!code) continue
        actions.push(code)
        if (value && typeof value === 'object') params[code] = value as Record<string, unknown>
      }
    } else if (item != null) {
      add(String(item))
    }
  }
  if (Array.isArray(v)) v.forEach(add)
  else add(v)
  const unique = [...new Set(actions)]
  return Object.keys(params).length ? { actions: unique, params } : { actions: unique }
}

function withAction<T extends { action_process?: unknown }>(obj: T): T {
  const { actions, params } = normalizeActionProcess(obj.action_process)
  return { ...obj, action_process: actions, action_params: params }
}

/**
 * vehicle_status.abnormal_feedback → 訊息陣列（空陣列 = 無異常）。
 * 車端格式不固定：空字串、單一訊息字串、陣列，或把 list 轉成字串（JSON "[\"a\"]"、Python "['a', 'b']"、空的 "[]"）
 */
export function normalizeAbnormalFeedback(v: unknown): string[] {
  const out: string[] = []
  const add = (x: unknown) => {
    if (x == null) return
    if (Array.isArray(x)) return x.forEach(add)
    if (typeof x !== 'string') return add(String(x))
    const s = x.trim()
    if (!s || s === '[]' || s === 'None' || s === 'null') return
    if (s.startsWith('[') && s.endsWith(']')) {
      try {
        return add(JSON.parse(s))
      } catch {
        // Python 的 str(list)：單引號 / 雙引號字串
        const items = [...s.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? m[2])
        if (items.length) return items.forEach(add)
      }
    }
    if (!out.includes(s)) out.push(s)
  }
  add(v)
  return out
}

function parseJsonString<T>(raw: StdString): T | undefined {
  try {
    return JSON.parse(raw.data) as T
  } catch (err) {
    console.warn('[ros] JSON parse failed:', raw.data, err)
    return undefined
  }
}

export function quaternionToYaw({ x, y, z, w }: { x: number; y: number; z: number; w: number }): number {
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
}

export const TOPICS = {
  missionReadStatus: {
    name: '/mission_control/read/status',
    messageType: 'std_msgs/String',
    parse: (raw) => {
      const r = parseJsonString<MissionReadStatus>(raw)
      return r?.info ? { ...r, info: withAction(r.info) } : r
    },
  } satisfies TopicDef<StdString, MissionReadStatus | undefined>,

  missionWriteStatus: {
    name: '/mission_control/write/status',
    messageType: 'std_msgs/String',
    parse: (raw) => parseJsonString<MissionWriteStatus>(raw),
  } satisfies TopicDef<StdString, MissionWriteStatus | undefined>,

  ioInfo: {
    name: '/kenmec_fork/io_info',
    messageType: 'std_msgs/String',
    throttleRate: 500,
    parse: (raw) => parseJsonString<IoInfo>(raw),
  } satisfies TopicDef<StdString, IoInfo | undefined>,

  vehicleStatus: {
    name: '/kenmec_fork/vehicle_status',
    messageType: 'std_msgs/String',
    throttleRate: 500,
    parse: (raw) => {
      const v = parseJsonString<VehicleStatus>(raw)
      return v && { ...v, abnormal_feedback: normalizeAbnormalFeedback(v.abnormal_feedback) }
    },
  } satisfies TopicDef<StdString, VehicleStatus | undefined>,

  /** actionlib feedback：feedback 若包成 feedback_json 字串就先解析，解析失敗的訊息略過 */
  hasMission: {
    name: '/kenmec_fork/has_mission',
    messageType: 'std_msgs/Bool',
    throttleRate: 500,
    parse: (raw) => raw.data,
  } satisfies TopicDef<StdBool, boolean>,

  missionFeedback: {
    name: '/kenmec_fork/fleet_manager/mission/feedback',
    messageType: 'kenmec_fork_socket/MissionActionFeedback',
    parse: (raw): MissionActionFeedback | undefined => {
      const json = raw.feedback.feedback_json
      const feedback =
        typeof json === 'string' ? parseJsonString<MissionFeedback>({ data: json }) : (raw.feedback as MissionFeedback)
      return feedback ? { ...raw, feedback: withAction(feedback) } : undefined
    },
  } satisfies TopicDef<MissionActionFeedbackMsg, MissionActionFeedback | undefined>,

  errorInfo: {
    name: '/kenmec_fork/error_info',
    messageType: 'std_msgs/String',
    throttleRate: 500,
    parse: (raw) => parseJsonString<ErrorInfo>(raw),
  } satisfies TopicDef<StdString, ErrorInfo | undefined>,

  odom: {
    name: '/hdl_odom',
    messageType: 'nav_msgs/Odometry',
    throttleRate: 100,
    parse: (raw): RobotPose => {
      const { position, orientation } = raw.pose.pose
      return { x: position.x, y: position.y, yaw: quaternionToYaw(orientation), orientation }
    },
  } satisfies TopicDef<Odometry, RobotPose>,
} as const
