import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Topic, type Ros } from 'roslib'
import { RosContext, type RosContextValue } from '../ros/RosContext'
import { TOPICS, type TopicDef } from '../ros/topics'

/** 取得共用的 ROS 連線（必須包在 <RosProvider> 底下） */
export function useRos(): RosContextValue {
  const ctx = useContext(RosContext)
  if (!ctx) throw new Error('useRos must be used inside <RosProvider>')
  return ctx
}

interface UseRosTopicOptions {
  /** false 時暫停訂閱 */
  enabled?: boolean
}

/**
 * 同一條連線上，同名 topic 只建一個 Topic 實例，所有元件共用。
 *
 * roslib 每個 Topic 實例都會各自向 rosbridge 訂閱一次（rosbridge 就每筆送 N 份），
 * 而收到的訊息是依 topic 名稱在 ros 上廣播給所有同名實例，所以 N 個元件各自 new Topic
 * 時，每筆訊息會觸發 N×N 次 handler。共用一個實例後只訂閱一次：
 * subscribe(handler) 只是多掛一個 listener，unsubscribe(handler) 要等最後一個 listener
 * 移除才真的向 rosbridge 退訂，之後再 subscribe 會重新訂閱，所以實例可以一直留著。
 *
 * key 只用名稱（不含節流等參數）：同名但參數不同的兩個實例照樣會收到彼此的訊息，
 * 分開建沒有意義。同一個名稱請只在 TOPICS 定義一次。
 */
const sharedTopics = new WeakMap<Ros, Map<string, Topic<unknown>>>()

function getSharedTopic<Raw>(
  ros: Ros,
  {
    name,
    messageType,
    throttleRate = 0,
    compression = 'none',
  }: Pick<TopicDef<Raw, unknown>, 'name' | 'messageType' | 'throttleRate' | 'compression'>,
): Topic<Raw> {
  let byName = sharedTopics.get(ros)
  if (!byName) {
    byName = new Map()
    sharedTopics.set(ros, byName)
  }
  let topic = byName.get(name)
  if (!topic) {
    topic = new Topic<unknown>({
      ros,
      name,
      messageType,
      compression,
      throttle_rate: throttleRate,
      // 有節流時 rosbridge 只留最新一筆、照間隔送：拿到的永遠是最新值。
      // 只設 throttle_rate 的話，間隔內的訊息直接丟，送來的不一定是最新的。
      queue_length: throttleRate > 0 ? 1 : 0,
    })
    byName.set(name, topic)
  }
  return topic as Topic<Raw>
}

/**
 * 通用訂閱 hook。parse 回傳 undefined 的訊息會被略過（保留上一筆）。
 * 回傳 null 代表尚未收到任何訊息。
 */
export function useRosTopic<Raw, T>(
  def: TopicDef<Raw, T | undefined>,
  { enabled = true }: UseRosTopicOptions = {},
): T | null {
  const { ros } = useRos()
  const [value, setValue] = useState<T | null>(null)

  // parse 放 ref，避免呼叫端傳 inline function 時一直重新訂閱
  const parseRef = useRef(def.parse)
  useEffect(() => {
    parseRef.current = def.parse
  }, [def.parse])

  const { name, messageType, throttleRate, compression } = def

  useEffect(() => {
    if (!ros || !enabled) return undefined

    const topic = getSharedTopic<Raw>(ros, { name, messageType, throttleRate, compression })
    const handler = (raw: Raw) => {
      const parsed = parseRef.current(raw)
      if (parsed !== undefined) setValue(parsed)
    }
    topic.subscribe(handler)

    return () => {
      topic.unsubscribe(handler)
    }
  }, [ros, enabled, name, messageType, throttleRate, compression])

  return value
}

/**
 * 通用發布 hook。掛載時就先 advertise：ROS1 剛 advertise 時訂閱端還沒連上，
 * 若等到按下按鈕才 advertise，第一筆訊息可能會掉。
 * 回傳的 publish() 在未連線時回傳 false。
 */
export function useRosPublisher<T>({ name, messageType }: { name: string; messageType: string }) {
  const { ros, connected } = useRos()
  const topicRef = useRef<Topic<T> | null>(null)

  useEffect(() => {
    if (!ros) return undefined
    const topic = new Topic<T>({ ros, name, messageType, queue_size: 1 })
    topic.advertise()
    topicRef.current = topic
    return () => {
      topic.unadvertise()
      topicRef.current = null
    }
  }, [ros, name, messageType])

  return useCallback(
    (msg: T) => {
      if (!connected || !topicRef.current) return false
      topicRef.current.publish(msg)
      return true
    },
    [connected],
  )
}

/* ---------- 各 topic 專用 hook ---------- */

/** /mission_control/read/status：任務狀態、AMR ID、警告 */
export const useMissionReadStatus = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.missionReadStatus, opts)

/** /mission_control/write/status：下發的任務狀態 */
export const useMissionWriteStatus = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.missionWriteStatus, opts)

/** /kenmec_fork/io_info：IO、電量、手自動模式 */
export const useIoInfo = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.ioInfo, opts)

/** /kenmec_fork/vehicle_status：車輛、充電站、韌體連線與各安全裝置狀態 */
export const useVehicleStatus = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.vehicleStatus, opts)

/** /kenmec_fork/fleet_manager/mission/feedback：任務 action 的 feedback（目前狀態、動作進度、導航狀態等） */
export const useFeedbackFromAction = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.missionFeedback, opts)

/** /kenmec_fork/has_mission：目前是否有任務（null = 尚未收到） */
export const useHasMission = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.hasMission, opts)

/** /kenmec_fork/error_info：錯誤碼與訊息 */
export const useErrorInfo = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.errorInfo, opts)

/** /hdl_odom：位置 x、y 與 yaw（預設 rosbridge 節流 100ms） */
export const useRobotPose = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.odom, opts)

/** /transform_probability：NDT 比對分數 */
export const useNdtScore = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.transformProbability, opts)

/** /kenmec_fork/localization_check：true = 定位異常 */
export const useLocalizationCheck = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.localizationCheck, opts)

/** /kenmec_fork/web_scan_2d：給地圖頁疊圖用的 2D 點雲（enabled=false 時車端節點也會停止處理） */
export const useWebScan2d = (opts?: UseRosTopicOptions) => useRosTopic(TOPICS.webScan2d, opts)

/** 一次拿齊常用狀態（整理自舊版 RobotState 元件） */
export function useAgvStatus() {
  const { connected } = useRos()
  const readStatus = useMissionReadStatus()
  const writeStatus = useMissionWriteStatus()
  const io = useIoInfo()
  const errorInfo = useErrorInfo()
  const pose = useRobotPose()

  return {
    connected,
    readStatus,
    writeStatus,
    io,
    errorInfo,
    pose,
    // 衍生欄位
    amrId: readStatus?.info.amr_id ?? null,
    warningMsg: readStatus?.info.warning_msg ?? '',
    debugMsg: readStatus?.info.debug ?? '',
    battery: io?.battery_info.battery ?? null,
    isAuto: io ? io.manual_mode !== 0 : null,
  }
}
