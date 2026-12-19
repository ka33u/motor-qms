import { Button, Modal, Input, Popover, QRCode } from 'antd'
import { ScanLine, QrCode, ImagePlus } from 'lucide-react'
import { useRef, useState, useEffect } from 'react'

type Source = HTMLVideoElement | ImageBitmap
async function decode(source: Source, detector: any) {
  if (detector) {
    try {
      const [first] = await detector.detect(source)
      if (first?.rawValue) return first.rawValue
    } catch {}
  }
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.width
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.height
  if (!w || !h) return
  const scale = Math.min(1, 960 / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const { default: jsQR } = await import('jsqr')
  return jsQR(frame.data, frame.width, frame.height)?.data
}
export function CodeLabel({ value, print = false }: { value: string; print?: boolean }) {
  if (!value) return null
  if (print)
    return (
      <div style={{ float: 'right' }}>
        <QRCode value={value} size={80} type="svg" bordered={false} />
      </div>
    )
  return (
    <Popover
      trigger="click"
      content={
        <div style={{ textAlign: 'center', overflowWrap: 'anywhere', maxWidth: 200 }}>
          <QRCode value={value} size={200} type="svg" />
          <strong>{value}</strong>
        </div>
      }
    >
      <Button aria-label="显示对象二维码" type="text" icon={<QrCode size={18} />} />
    </Popover>
  )
}
export function Scan({ onCode }: { onCode: (code: string) => void }) {
  const [open, set] = useState(false),
    [code, write] = useState(''),
    [error, notice] = useState('')
  const video = useRef<HTMLVideoElement>(null),
    file = useRef<HTMLInputElement>(null)
  const consumed = useRef(false)
  const done = (s: string) => {
    if (s?.trim() && !consumed.current) {
      consumed.current = true
      set(false)
      onCode(s.trim())
    }
  }
  useEffect(() => {
    if (!open) return
    let stream: MediaStream | undefined,
      alive = true,
      timer: any
    async function start() {
      try {
        const detector = (window as any).BarcodeDetector
        const reader = detector ? new detector() : null
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (!alive || !video.current) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        video.current.srcObject = stream
        async function scan() {
          if (!alive || !video.current) return
          try {
            const result = await decode(video.current, reader)
            if (result && alive) {
              done(result)
              return
            }
          } catch {}
          if (alive) timer = setTimeout(scan, 300)
        }
        scan()
      } catch {
        if (alive) notice('当前无法启用相机，可从相册选择二维码，也可用扫码枪或手输。')
      }
    }
    start()
    return () => {
      alive = false
      clearTimeout(timer)
      stream?.getTracks().forEach((t) => t.stop())
    }
  }, [open])
  async function photo(f?: File) {
    if (!f) return
    let bitmap: ImageBitmap | undefined
    try {
      bitmap = await createImageBitmap(f)
      const result = await decode(bitmap, null)
      if (result) done(result)
      else notice('未识别出二维码，请换用更清晰的照片。')
    } catch {
      notice('无法读取图片，请重新选择。')
    } finally {
      bitmap?.close()
    }
  }
  return (
    <>
      <Button
        aria-label="扫码"
        icon={<ScanLine size={18} />}
        onClick={() => {
          consumed.current = false
          write('')
          notice('')
          set(true)
        }}
      />
      <Modal
        open={open}
        title="扫描对象编码"
        onCancel={() => {
          consumed.current = true
          set(false)
        }}
        onOk={() => done(code)}
        okButtonProps={{ disabled: !code.trim() }}
        destroyOnHidden
      >
        <div className="stack">
          <video
            ref={video}
            playsInline
            autoPlay
            muted
            style={{ width: '100%', maxHeight: '40vh' }}
            onLoadedMetadata={() => notice('')}
          />
          {error && <p>{error}</p>}
          <input
            ref={file}
            hidden
            type="file"
            accept="image/*"
            aria-label="二维码照片"
            onChange={(e) => {
              photo(e.target.files?.[0])
              e.target.value = ''
            }}
          />
          <Button icon={<ImagePlus size={16} />} onClick={() => file.current?.click()}>
            从相册识别二维码
          </Button>
          <Input
            value={code}
            autoFocus
            placeholder="输入或粘贴编码"
            onChange={(e) => write(e.target.value)}
            onPressEnter={() => done(code)}
          />
        </div>
      </Modal>
    </>
  )
}
export default Scan
