import React, { useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Check, Copy, Download, ExternalLink, QrCode, X } from 'lucide-react'

export type QrClientLink = {
  label: string
  href: string
}

type QrShareModalProps = {
  title: string
  subtitle?: string
  url: string
  clientLinks?: QrClientLink[]
  onClose: () => void
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback to textarea copy
  }
  const input = document.createElement('textarea')
  input.value = text
  input.setAttribute('readonly', 'true')
  input.style.position = 'fixed'
  input.style.left = '-9999px'
  document.body.appendChild(input)
  input.select()
  input.setSelectionRange(0, text.length)
  const ok = document.execCommand('copy')
  document.body.removeChild(input)
  return ok
}

export function QrShareModal({ title, subtitle, url, clientLinks = [], onClose }: QrShareModalProps) {
  const [copied, setCopied] = useState(false)
  const qrWrapRef = useRef<HTMLDivElement | null>(null)

  const handleCopy = async () => {
    await copyText(url)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  const handleDownloadSvg = () => {
    const svg = qrWrapRef.current?.querySelector('svg')
    if (!svg) return
    const serializer = new XMLSerializer()
    const source = serializer.serializeToString(svg)
    const blob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' })
    const downloadUrl = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = downloadUrl
    a.download = `${title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || 'proxynest-qr'}.svg`
    a.click()
    URL.revokeObjectURL(downloadUrl)
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal qr-modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460, width: '94vw' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 16 }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8, fontSize: '1.1em' }}>
              <QrCode size={18} style={{ color: 'var(--c-primary)', flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
            </h2>
            {subtitle && (
              <div style={{ fontSize: '.82em', color: 'var(--c-text-dim)', marginTop: 4, wordBreak: 'break-all' }}>
                {subtitle}
              </div>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} aria-label="关闭弹窗">
            <X size={15} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
          <div
            ref={qrWrapRef}
            style={{
              background: '#ffffff',
              padding: 16,
              borderRadius: 14,
              border: '1px solid #e5e7eb',
              boxShadow: '0 4px 18px rgba(0,0,0,.08)',
              lineHeight: 0
            }}
          >
            <QRCodeSVG value={url} size={212} level="M" bgColor="#ffffff" fgColor="#111827" />
          </div>

          <div
            style={{
              width: '100%',
              background: 'var(--c-bg)',
              border: '1px solid var(--c-border)',
              borderRadius: 8,
              padding: '10px 12px',
              fontSize: '.8em',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              color: 'var(--c-text-dim)',
              wordBreak: 'break-all',
              maxHeight: 96,
              overflowY: 'auto'
            }}
          >
            {url}
          </div>

          <div style={{ display: 'flex', gap: 8, width: '100%', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" style={{ flex: 1, minWidth: 130 }} onClick={handleCopy}>
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copied ? '已复制链接' : '复制链接'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={handleDownloadSvg} title="下载二维码 SVG">
              <Download size={15} />
              保存二维码
            </button>
          </div>

          {clientLinks.length > 0 && (
            <div style={{ width: '100%', paddingTop: 10, borderTop: '1px solid var(--c-border)' }}>
              <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)', marginBottom: 8 }}>一键拉起客户端导入</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {clientLinks.map((item) => (
                  <a
                    key={item.label}
                    href={item.href}
                    className="btn btn-ghost btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLink size={13} />
                    {item.label}
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
