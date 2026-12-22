import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Film,
  Globe,
  KeyRound,
  Link2,
  QrCode,
  RefreshCw,
  Share2,
  ShieldAlert,
  Sparkles,
  Star,
  Tv,
  Zap
} from 'lucide-react'
import { api } from '../api'
import { QrShareModal, type QrClientLink } from '../components/QrShareModal'
import type { ArtifactEntity } from '../types'

type ArtifactGroup = {
  slug: string
  title: string
  nodeCount: number
  updatedAt: string
  clash?: ArtifactEntity
  v2ray?: ArtifactEntity
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fallback below
  }
  const input = document.createElement('textarea')
  input.value = text
  input.setAttribute('readonly', 'true')
  input.style.position = 'fixed'
  input.style.left = '-9999px'
  document.body.appendChild(input)
  input.select()
  input.setSelectionRange(0, text.length)
  document.execCommand('copy')
  document.body.removeChild(input)
}

function groupIcon(slug: string) {
  if (slug === 'reusable') return <Star size={17} style={{ color: '#a855f7' }} />
  if (slug === 'speed') return <Zap size={17} style={{ color: 'var(--c-warning)' }} />
  if (slug === 'country-backup') return <Globe size={17} style={{ color: 'var(--c-info)' }} />
  if (slug.includes('openai')) return <Sparkles size={17} style={{ color: '#10b981' }} />
  if (slug.includes('netflix') || slug.includes('disney')) return <Film size={17} style={{ color: '#ef4444' }} />
  if (slug.includes('youtube')) return <Tv size={17} style={{ color: '#f97316' }} />
  if (slug === 'suspicious') return <ShieldAlert size={17} style={{ color: 'var(--c-danger)' }} />
  return <Share2 size={17} style={{ color: 'var(--c-primary)' }} />
}

const groupOrder = (slug: string): number => {
  const order: Record<string, number> = {
    alive: 1,
    reusable: 2,
    speed: 3,
    'country-backup': 4,
    'platform/openai': 5,
    'platform/youtube': 6,
    'platform/netflix': 7,
    'platform/disney': 8,
    suspicious: 99
  }
  return order[slug] ?? 50
}

function clientImportLinks(artifact: ArtifactEntity): QrClientLink[] {
  const encoded = encodeURIComponent(artifact.url)
  if (artifact.format === 'clash') {
    return [
      { label: 'Clash Verge / Mihomo', href: `clash://install-config?url=${encoded}&name=${encodeURIComponent(artifact.title)}` }
    ]
  }
  return [
    { label: 'v2rayNG', href: `v2rayng://install-sub?url=${encoded}&name=${encodeURIComponent(artifact.title)}` },
    { label: 'Shadowrocket', href: `sub://${btoa(artifact.url)}` }
  ]
}

export function ArtifactsPage() {
  const navigate = useNavigate()
  const [artifacts, setArtifacts] = useState<ArtifactEntity[]>([])
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [hideEmpty, setHideEmpty] = useState(true)
  const [qrArtifact, setQrArtifact] = useState<ArtifactEntity | null>(null)

  const fetchArtifacts = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api.artifacts.list()
      setArtifacts(data.items)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchArtifacts()
  }, [fetchArtifacts])

  const flashToast = (message: string, key?: string) => {
    if (key) setCopiedKey(key)
    setToast(message)
    setTimeout(() => {
      setToast(null)
      if (key) setCopiedKey(null)
    }, 1800)
  }

  const copyArtifactUrl = async (artifact: ArtifactEntity) => {
    await copyText(artifact.url)
    flashToast(`已复制 ${artifact.title}`, artifact.key)
  }

  const copyAll = async () => {
    const urls = artifacts.filter((a) => a.nodeCount > 0).map((a) => a.url).filter(Boolean)
    if (!urls.length) return
    await copyText(urls.join('\n'))
    flashToast(`已复制 ${urls.length} 条非空订阅`, '__all__')
  }

  const handleRegenerateToken = async () => {
    if (!confirm('确定重置订阅 Token？旧的订阅链接将立即失效。')) return
    try {
      const data = await api.settings.regenerateSubToken()
      setArtifacts(data.items)
      flashToast('订阅 Token 已重置')
    } catch (e) {
      alert(e instanceof Error ? e.message : '重置失败')
    }
  }

  const groups = useMemo<ArtifactGroup[]>(() => {
    const map = new Map<string, ArtifactGroup>()
    for (const item of artifacts) {
      const slug = item.key.replace(/_(yaml|txt)$/, '').replace(/^platform_/, 'platform/')
      const baseTitle = item.title.replace(/\s+(Clash|v2ray)$/i, '')
      const existing = map.get(slug) ?? {
        slug,
        title: baseTitle,
        nodeCount: item.nodeCount,
        updatedAt: item.updatedAt
      }
      if (item.format === 'clash') existing.clash = item
      else existing.v2ray = item
      existing.nodeCount = Math.max(existing.nodeCount, item.nodeCount)
      if (item.updatedAt > existing.updatedAt) existing.updatedAt = item.updatedAt
      map.set(slug, existing)
    }
    return [...map.values()].sort((a, b) => groupOrder(a.slug) - groupOrder(b.slug))
  }, [artifacts])

  const emptyCount = groups.filter((g) => g.nodeCount === 0).length
  const visibleGroups = hideEmpty ? groups.filter((g) => g.nodeCount > 0) : groups

  if (loading) return <div className="loading">加载中...</div>

  return (
    <div>
      {toast && <div className="toast toast-success">{toast}</div>}

      {qrArtifact && (
        <QrShareModal
          title={qrArtifact.title}
          subtitle={`包含 ${qrArtifact.nodeCount} 个节点 · ${qrArtifact.format === 'clash' ? 'Clash / Mihomo YAML' : 'v2rayN / Shadowrocket Base64'}`}
          url={qrArtifact.url}
          clientLinks={clientImportLinks(qrArtifact)}
          onClose={() => setQrArtifact(null)}
        />
      )}

      <div className="page-header">
        <div className="section-title" style={{ marginBottom: 0 }}>
          <Share2 size={22} style={{ color: 'var(--c-primary)' }} />
          订阅输出
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {emptyCount > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setHideEmpty(!hideEmpty)}>
              {hideEmpty ? <Eye size={14} /> : <EyeOff size={14} />}
              {hideEmpty ? `显示空订阅 (${emptyCount})` : '隐藏空订阅'}
            </button>
          )}
          {artifacts.length > 0 && (
            <button type="button" className="btn btn-primary btn-sm" onClick={copyAll}>
              <Copy size={14} />
              复制非空订阅
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={fetchArtifacts}>
            <RefreshCw size={14} />
            刷新
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/shares')}>
            <Link2 size={14} />
            创建分发链接
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={handleRegenerateToken}>
            <KeyRound size={14} />
            重置 Token
          </button>
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <Share2 size={42} />
            <span>暂无生成订阅，请先前往「任务中心」运行一次测活或全量任务</span>
          </div>
        </div>
      ) : visibleGroups.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <Share2 size={42} />
            <span>当前所有订阅节点数均为 0，可点击右上角「显示空订阅」查看明细或重新运行测试任务</span>
          </div>
        </div>
      ) : (
        <div className="grid-cards">
          {visibleGroups.map((group) => (
            <div
              key={group.slug}
              className="card"
              style={{
                padding: '18px 20px',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                opacity: group.nodeCount === 0 ? 0.72 : 1
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 9,
                      background: 'var(--c-surface-muted)',
                      border: '1px solid var(--c-border)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0
                    }}
                  >
                    {groupIcon(group.slug)}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: '1em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {group.title}
                    </div>
                    <div style={{ fontSize: '.76em', color: 'var(--c-text-dim)' }}>
                      更新于 {new Date(group.updatedAt).toLocaleString('zh-CN')}
                    </div>
                  </div>
                </div>
                <span className={`badge ${group.nodeCount > 0 ? 'badge-success' : 'badge-dim'}`}>
                  {group.nodeCount} 节点
                </span>
              </div>

              {[
                { label: 'Clash / Mihomo', item: group.clash, badgeCls: 'badge-info' },
                { label: 'v2rayN / Shadowrocket', item: group.v2ray, badgeCls: 'badge-warning' }
              ].map(({ label, item, badgeCls }) =>
                item ? (
                  <div
                    key={item.key}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '10px 12px',
                      borderRadius: 9,
                      background: 'var(--c-surface-muted)',
                      border: '1px solid var(--c-border)'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <span className={`badge ${badgeCls}`}>{label}</span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="btn btn-primary btn-xs" onClick={() => copyArtifactUrl(item)}>
                          {copiedKey === item.key ? <Check size={12} /> : <Copy size={12} />}
                          {copiedKey === item.key ? '已复制' : '复制'}
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrArtifact(item)}>
                          <QrCode size={12} />
                          扫码导入
                        </button>
                      </div>
                    </div>
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        fontSize: '.78em',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        color: 'var(--c-text-dim)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'block'
                      }}
                      title={item.url}
                    >
                      {item.url}
                    </a>
                  </div>
                ) : null
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
