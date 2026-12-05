import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  Collapse,
  Descriptions,
  Empty,
  Image,
  Modal,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableColumnsType,
} from 'antd'
import {
  CameraOutlined,
  DownloadOutlined,
  EyeOutlined,
  FullscreenOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import {
  VISION_API,
  fetchResult,
  fileUrl,
  snapshotUrl,
  streamUrl,
  usePageVisible,
  usePolling,
  type ResultImage,
  type ResultItem,
  type ResultList,
  type ResultMode,
  type VisionStatus,
} from './api'
import './VisionPage.css'

const PAGE_SIZE = 10

const MODE_COLOR: Record<ResultMode, string> = {
  mode1: 'blue',
  mode2: 'purple',
  mode3: 'cyan',
  unknown: 'default',
}

const pad = (n: number) => String(n).padStart(2, '0')
/** ISO → 2026-08-10 10:29:24 */
function formatTime(iso: string | null) {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const num = (v: number | undefined, digits: number) => (typeof v === 'number' ? v.toFixed(digits) : '-')

/* ------------------------------------------------------------------ */
/* 即時影像                                                            */
/* ------------------------------------------------------------------ */

function LiveStreamCard({ status, statusError }: { status: VisionStatus | null; statusError: string | null }) {
  const { t } = useTranslation()
  const pageVisible = usePageVisible()
  const [paused, setPaused] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [broken, setBroken] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)

  const playing = !paused && pageVisible
  const src = playing ? streamUrl(nonce) : null

  // 直接操作 src：卸載 / 暫停時一定要清掉，瀏覽器才會關閉 MJPEG 連線（後端沒人看就會停 ffmpeg）
  useEffect(() => {
    const img = imgRef.current
    if (!img || !src) return
    img.src = src
    return () => {
      img.removeAttribute('src')
    }
  }, [src])

  // 串流斷掉（後端重啟等）3 秒後自動重連
  useEffect(() => {
    if (!broken || !playing) return
    const timer = window.setTimeout(() => {
      setBroken(false)
      setNonce((n) => n + 1)
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [broken, playing])

  const cap = status?.capture
  const windowFound = !!status?.window
  const live = playing && !!cap?.running && !cap.lastError && (cap.fps ?? 0) > 0

  let overlay: ReactNode = null
  if (statusError) overlay = t('vision.live.serverError', { msg: statusError })
  else if (!status) overlay = <Spin />
  else if (!status.ffmpeg) overlay = t('vision.live.noFfmpeg')
  else if (!status.xwininfo) overlay = t('vision.live.noXwininfo')
  else if (!windowFound) overlay = t('vision.live.noWindow', { title: status.windowTitle, display: status.display })
  else if (!status.window?.viewable) overlay = t('vision.live.notViewable')
  else if (!playing) overlay = t('vision.live.paused')
  else if (cap?.lastError) overlay = cap.lastError
  else if (broken) overlay = t('vision.live.reconnecting')

  const badge = live ? (
    <Badge status="processing" color="red" text={t('vision.live.live', { fps: cap?.fps ?? 0 })} />
  ) : (
    <Badge status="default" text={t('vision.live.offline')} />
  )

  return (
    <Card
      size="small"
      title={
        <span className="vp-card-title">
          <CameraOutlined /> {t('vision.live.title')}
        </span>
      }
      extra={
        <div className="vp-actions">
          {badge}
          <Tooltip title={t(paused ? 'vision.live.play' : 'vision.live.pause')}>
            <Button
              type="text"
              size="small"
              icon={paused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
              onClick={() => setPaused((p) => !p)}
            />
          </Tooltip>
          <Tooltip title={t('vision.live.snapshot')}>
            <Button
              type="text"
              size="small"
              icon={<DownloadOutlined />}
              disabled={!windowFound}
              href={snapshotUrl()}
              target="_blank"
            />
          </Tooltip>
          <Tooltip title={t('vision.live.fullscreen')}>
            <Button
              type="text"
              size="small"
              icon={<FullscreenOutlined />}
              onClick={() => void boxRef.current?.requestFullscreen?.()}
            />
          </Tooltip>
        </div>
      }
    >
      <div className="vp-stream" ref={boxRef}>
        {src && (
          <img
            ref={imgRef}
            alt={t('vision.live.title')}
            className={overlay ? 'vp-stream-img is-dim' : 'vp-stream-img'}
            onError={() => setBroken(true)}
          />
        )}
        {overlay && <div className="vp-stream-overlay">{overlay}</div>}
      </div>
      <Typography.Text type="secondary" className="vp-note">
        {t('vision.live.note', { title: status?.windowTitle ?? 'RealSense Live Feed' })}
        {cap?.mode && ` · ${t(`vision.live.mode.${cap.mode}`)}`}
      </Typography.Text>
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* 辨識結果                                                            */
/* ------------------------------------------------------------------ */

function ModeTag({ mode }: { mode: ResultMode }) {
  const { t } = useTranslation()
  return (
    <Tag color={MODE_COLOR[mode]} variant="filled">
      {t(`vision.mode.${mode}`)}
    </Tag>
  )
}

function SuccessTag({ item }: { item: ResultItem }) {
  const { t } = useTranslation()
  if (item.result?.success === true) return <Tag color="success">{t('vision.result.success')}</Tag>
  if (item.result?.success === false) return <Tag color="error">{t('vision.result.failed')}</Tag>
  if (item.mode === 'unknown') return <Tag>{t('vision.result.noImage')}</Tag>
  return <Typography.Text type="secondary">-</Typography.Text>
}

/** cols：寬螢幕時的欄數（最新結果卡片較窄用 2，詳細視窗用 3） */
function PoseDescriptions({ item, cols }: { item: ResultItem; cols: 2 | 3 }) {
  const { t } = useTranslation()
  const pose = item.result?.pose_6d
  const size = item.result?.pallet_size_data
  // 3 欄時「時間」「棧板高」佔 2 格把整列補滿；2 欄時剛好成對
  const wide = { xs: 1, sm: cols - 1 }
  return (
    <Descriptions
      size="small"
      bordered
      column={{ xs: 1, sm: cols }}
      items={[
        { key: 'time', label: t('vision.result.time'), children: formatTime(item.time), span: wide },
        {
          key: 'mode',
          label: t('vision.result.mode'),
          children: (
            <span className="vp-tags">
              <ModeTag mode={item.mode} />
              <SuccessTag item={item} />
            </span>
          ),
        },
        ...(pose
          ? [
              { key: 'x', label: 'X (mm)', children: num(pose.x, 1) },
              { key: 'y', label: 'Y (mm)', children: num(pose.y, 1) },
              { key: 'z', label: 'Z (mm)', children: num(pose.z, 1) },
              { key: 'rx', label: 'Rx', children: num(pose.rx, 3) },
              { key: 'ry', label: 'Ry', children: num(pose.ry, 3) },
              { key: 'rz', label: 'Rz', children: num(pose.rz, 3) },
            ]
          : []),
        ...(size
          ? [
              { key: 'w', label: t('vision.result.width'), children: `${num(size.estimated_width, 1)} mm` },
              {
                key: 'h',
                label: t('vision.result.height'),
                children: `${num(size.estimated_height, 1)} mm`,
                span: wide,
              },
            ]
          : []),
      ]}
    />
  )
}

function ResultImageView({ id, path, className }: { id: string; path: string | null; className?: string }) {
  const { t } = useTranslation()
  if (!path) return <Empty className={className} description={t('vision.result.noImage')} />
  return <Image className={className} src={fileUrl(id, path)} alt={path} />
}

function LatestCard({ latest, onOpen }: { latest: ResultItem | null | undefined; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  return (
    <Card
      size="small"
      title={t('vision.latest.title')}
      extra={
        latest && (
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => onOpen(latest.id)}>
            {t('vision.result.allImages')}
          </Button>
        )
      }
    >
      {latest === undefined ? (
        <div className="vp-center">
          <Spin />
        </div>
      ) : latest === null ? (
        <Empty description={t('vision.latest.empty')} />
      ) : (
        <div className="vp-latest">
          <div className="vp-latest-img">
            <ResultImageView id={latest.id} path={latest.mainImage} />
          </div>
          <PoseDescriptions item={latest} cols={2} />
        </div>
      )}
    </Card>
  )
}

const KIND_ORDER = ['pose_overlay', 'mode2_result', 'mode3_detection', 'yolo_detection', 'block_centers', 'rgb', 'depth', 'other']

function ImageGrid({ id, images }: { id: string; images: ResultImage[] }) {
  const { t } = useTranslation()
  const sorted = [...images].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
  return (
    <div className="vp-grid">
      {sorted.map((img) => (
        <figure key={img.path} className="vp-figure">
          <Image src={fileUrl(id, img.path)} alt={img.path} />
          <figcaption>{t(`vision.kind.${img.kind}`)}</figcaption>
        </figure>
      ))}
    </div>
  )
}

function ResultDetailModal({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<{ id: string; item: ResultItem | null; error: string | null } | null>(null)

  useEffect(() => {
    if (!id) return
    const ctrl = new AbortController()
    fetchResult(id, ctrl.signal)
      .then((item) => setDetail({ id, item, error: null }))
      .catch((e: Error) => {
        if (!ctrl.signal.aborted) setDetail({ id, item: null, error: e.message })
      })
    return () => ctrl.abort()
  }, [id])

  const current = detail && detail.id === id ? detail : null
  const item = current?.item

  return (
    <Modal
      open={!!id}
      onCancel={onClose}
      footer={null}
      width={1100}
      title={id && t('vision.detail.title', { id })}
      destroyOnHidden
    >
      {!current ? (
        <div className="vp-center">
          <Spin />
        </div>
      ) : current.error ? (
        <Alert type="error" title={current.error} />
      ) : item ? (
        <div className="vp-detail">
          <PoseDescriptions item={item} cols={3} />
          <Image.PreviewGroup>
            {item.images.length > 0 ? (
              <ImageGrid id={item.id} images={item.images} />
            ) : (
              <Empty description={t('vision.result.noImage')} />
            )}
            {item.groups && item.groups.length > 0 && (
              <Collapse
                size="small"
                items={item.groups.map((g) => ({
                  key: g.name,
                  label: t('vision.detail.group', { name: g.name, count: g.images.length }),
                  children: <ImageGrid id={item.id} images={g.images} />,
                }))}
              />
            )}
          </Image.PreviewGroup>
        </div>
      ) : null}
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* 頁面                                                                */
/* ------------------------------------------------------------------ */

export default function VisionPage() {
  const { t } = useTranslation()
  const [page, setPage] = useState(1)
  const [openId, setOpenId] = useState<string | null>(null)

  const status = usePolling<VisionStatus>(`${VISION_API}/status`, 2000)
  const results = usePolling<ResultList>(`${VISION_API}/results?offset=${(page - 1) * PAGE_SIZE}&limit=${PAGE_SIZE}`, 3000)

  const columns: TableColumnsType<ResultItem> = [
    {
      title: t('vision.result.time'),
      dataIndex: 'time',
      width: 180,
      render: (v: string | null) => <span className="vp-mono">{formatTime(v)}</span>,
    },
    { title: t('vision.result.mode'), dataIndex: 'mode', width: 110, render: (v: ResultMode) => <ModeTag mode={v} /> },
    { title: t('vision.result.status'), key: 'success', width: 100, render: (_, r) => <SuccessTag item={r} /> },
    {
      title: 'X / Y / Z (mm)',
      key: 'xyz',
      render: (_, r) => {
        const p = r.result?.pose_6d
        return <span className="vp-mono">{p ? `${num(p.x, 0)} / ${num(p.y, 0)} / ${num(p.z, 0)}` : '-'}</span>
      },
    },
    {
      title: t('vision.result.size'),
      key: 'size',
      render: (_, r) => {
        const s = r.result?.pallet_size_data
        return (
          <span className="vp-mono">{s ? `${num(s.estimated_width, 0)} × ${num(s.estimated_height, 0)}` : '-'}</span>
        )
      },
    },
    {
      title: '',
      key: 'open',
      width: 60,
      render: (_, r) => <Button type="text" size="small" icon={<EyeOutlined />} onClick={() => setOpenId(r.id)} />,
    },
  ]

  const resultsUnavailable = status.data && !status.data.results.available

  return (
    <div className="vp-page">
      {resultsUnavailable && (
        <Alert
          type="warning"
          showIcon
          title={t('vision.resultsUnavailable', { dir: status.data?.results.dir ?? t('vision.notConfigured') })}
        />
      )}

      <div className="vp-top">
        <LiveStreamCard status={status.data} statusError={status.error} />
        <LatestCard latest={results.error ? null : results.data?.latest} onOpen={setOpenId} />
      </div>

      <Card
        size="small"
        title={t('vision.history.title')}
        extra={
          <Button type="text" size="small" icon={<ReloadOutlined />} onClick={results.refresh}>
            {t('vision.history.refresh')}
          </Button>
        }
      >
        {results.error && !resultsUnavailable && <Alert type="error" title={results.error} className="vp-mb" />}
        <Table<ResultItem>
          size="small"
          rowKey="id"
          columns={columns}
          dataSource={results.data?.items ?? []}
          loading={!results.data && !results.error}
          scroll={{ x: 720 }}
          onRow={(r) => ({ onClick: () => setOpenId(r.id), className: 'vp-row' })}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: results.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => t('vision.history.total', { total }),
            onChange: setPage,
          }}
        />
      </Card>

      <ResultDetailModal id={openId} onClose={() => setOpenId(null)} />
    </div>
  )
}
