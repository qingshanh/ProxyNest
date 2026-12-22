import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  CalendarPlus,
  Check,
  Clock,
  Copy,
  Edit3,
  Link2,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  Trash2,
  X
} from 'lucide-react'
import { api } from '../api'
import { QrShareModal, type QrClientLink } from '../components/QrShareModal'
import type { ShareStatus, ShareTargetType, SubscriptionShareEntity } from '../types'

const TARGET_LABELS: Record<ShareTargetType, string> = {
  reusable: '优质节点池',
  alive: '活跃节点',
  speed: '测速合格节点',
  country_backup: '国家备用节点',
  platform_openai: 'OpenAI 解锁',
  platform_youtube: 'YouTube 解锁',
  platform_netflix: 'Netflix 解锁',
  platform_disney: 'Disney+ 解锁'
}

const STATUS_META: Record<ShareStatus, { label: string; cls: string }> = {
  active: { label: '生效中', cls: 'badge-success' },
  expired: { label: '已过期', cls: 'badge-danger' },
  disabled: { label: '已禁用', cls: 'badge-dim' },
  exhausted: { label: '次数耗尽', cls: 'badge-warning' }
}

type ExpiryPreset = '1h' | '24h' | '3d' | '7d' | '30d' | 'never' | 'custom'

const EXPIRY_PRESETS: Array<{ key: ExpiryPreset; label: string; ms: number | null }> = [
  { key: '1h', label: '1 小时', ms: 60 * 60 * 1000 },
  { key: '24h', label: '24 小时', ms: 24 * 60 * 60 * 1000 },
  { key: '3d', label: '3 天', ms: 3 * 24 * 60 * 60 * 1000 },
  { key: '7d', label: '7 天', ms: 7 * 24 * 60 * 60 * 1000 },
  { key: '30d', label: '30 天', ms: 30 * 24 * 60 * 60 * 1000 },
  { key: 'never', label: '永久', ms: null },
  { key: 'custom', label: '自定义', ms: null }
]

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

function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatExpiry(expiresAt: string | null): string {
  if (!expiresAt) return '永久有效'
  const target = new Date(expiresAt).getTime()
  if (Number.isNaN(target)) return expiresAt
  const diffMs = target - Date.now()
  if (diffMs <= 0) {
    return `已于 ${new Date(expiresAt).toLocaleString('zh-CN')} 过期`
  }
  const hours = Math.floor(diffMs / (60 * 60 * 1000))
  const days = Math.floor(hours / 24)
  if (days >= 1) {
    return `剩余 ${days} 天 ${hours % 24} 小时`
  }
  const mins = Math.floor(diffMs / (60 * 1000))
  if (hours >= 1) {
    return `剩余 ${hours} 小时 ${mins % 60} 分钟`
  }
  return `剩余 ${Math.max(1, mins)} 分钟`
}

function buildQrLinks(share: SubscriptionShareEntity, format: 'clash' | 'v2ray'): QrClientLink[] {
  const url = format === 'clash' ? share.clashUrl : share.v2rayUrl
  const encoded = encodeURIComponent(url)
  if (format === 'clash') {
    return [{ label: 'Clash Verge / Mihomo', href: `clash://install-config?url=${encoded}&name=${encodeURIComponent(share.name)}` }]
  }
  return [
    { label: 'v2rayNG', href: `v2rayng://install-sub?url=${encoded}&name=${encodeURIComponent(share.name)}` },
    { label: 'Shadowrocket', href: `sub://${btoa(url)}` }
  ]
}

export function SharesPage() {
  const [shares, setShares] = useState<SubscriptionShareEntity[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [qrState, setQrState] = useState<{ share: SubscriptionShareEntity; format: 'clash' | 'v2ray' } | null>(null)

  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<SubscriptionShareEntity | null>(null)
  const [formName, setFormName] = useState('')
  const [formTarget, setFormTarget] = useState<ShareTargetType>('reusable')
  const [formPreset, setFormPreset] = useState<ExpiryPreset>('7d')
  const [formCustomExpiry, setFormCustomExpiry] = useState('')
  const [formMaxNodes, setFormMaxNodes] = useState('')
  const [formMaxAccess, setFormMaxAccess] = useState('')
  const [formSmartTemplate, setFormSmartTemplate] = useState(true)
  const [formEnabled, setFormEnabled] = useState(true)
  const [formNote, setFormNote] = useState('')

  const showToast = (text: string, type: 'success' | 'error' = 'success', key?: string) => {
    if (key) setCopiedKey(key)
    setToast({ type, text })
    setTimeout(() => {
      setToast(null)
      if (key) setCopiedKey(null)
    }, 2000)
  }

  const fetchShares = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api.shares.list()
      setShares(data.items)
    } catch (e) {
      showToast(e instanceof Error ? e.message : '加载分发列表失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchShares()
  }, [fetchShares])

  const stats = useMemo(() => {
    const total = shares.length
    const active = shares.filter((s) => s.status === 'active').length
    const invalid = shares.filter((s) => s.status === 'expired' || s.status === 'exhausted').length
    const visits = shares.reduce((sum, s) => sum + s.accessCount, 0)
    return { total, active, invalid, visits }
  }, [shares])

  const openCreateModal = () => {
    setEditing(null)
    setFormName('')
    setFormTarget('reusable')
    setFormPreset('7d')
    setFormCustomExpiry('')
    setFormMaxNodes('')
    setFormMaxAccess('')
    setFormSmartTemplate(true)
    setFormEnabled(true)
    setFormNote('')
    setModalOpen(true)
  }

  const openEditModal = (share: SubscriptionShareEntity) => {
    setEditing(share)
    setFormName(share.name)
    setFormTarget(share.targetType)
    if (!share.expiresAt) {
      setFormPreset('never')
      setFormCustomExpiry('')
    } else {
      setFormPreset('custom')
      setFormCustomExpiry(toDatetimeLocalValue(share.expiresAt))
    }
    setFormMaxNodes(share.maxNodes != null ? String(share.maxNodes) : '')
    setFormMaxAccess(share.maxAccessCount != null ? String(share.maxAccessCount) : '')
    setFormSmartTemplate(share.smartTemplate)
    setFormEnabled(share.enabled)
    setFormNote(share.note || '')
    setModalOpen(true)
  }

  const resolveExpiresAt = (): string | null => {
    if (formPreset === 'never') return null
    if (formPreset === 'custom') {
      if (!formCustomExpiry) return null
      const dt = new Date(formCustomExpiry)
      if (Number.isNaN(dt.getTime())) throw new Error('自定义到期时间无效')
      return dt.toISOString()
    }
    const preset = EXPIRY_PRESETS.find((p) => p.key === formPreset)
    if (!preset || preset.ms == null) return null
    return new Date(Date.now() + preset.ms).toISOString()
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!formName.trim()) {
      showToast('请填写分发名称', 'error')
      return
    }
    setSaving(true)
    try {
      const expiresAt = resolveExpiresAt()
      const maxNodes = formMaxNodes.trim() ? Math.max(1, Math.floor(Number(formMaxNodes))) : null
      const maxAccessCount = formMaxAccess.trim() ? Math.max(1, Math.floor(Number(formMaxAccess))) : null
      if (maxNodes !== null && !Number.isFinite(maxNodes)) throw new Error('最大节点数无效')
      if (maxAccessCount !== null && !Number.isFinite(maxAccessCount)) throw new Error('最大访问次数无效')

      if (editing) {
        await api.shares.update(editing.id, {
          name: formName.trim(),
          targetType: formTarget,
          smartTemplate: formSmartTemplate,
          maxNodes,
          enabled: formEnabled,
          expiresAt,
          maxAccessCount,
          note: formNote.trim() || null
        })
        showToast('分发链接已更新')
      } else {
        await api.shares.create({
          name: formName.trim(),
          targetType: formTarget,
          smartTemplate: formSmartTemplate,
          maxNodes,
          enabled: formEnabled,
          expiresAt,
          maxAccessCount,
          note: formNote.trim() || null
        })
        showToast('分发链接已创建')
      }
      setModalOpen(false)
      await fetchShares()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleCopy = async (url: string, label: string, key: string) => {
    await copyText(url)
    showToast(`已复制 ${label}`, 'success', key)
  }

  const handleExtend7Days = async (share: SubscriptionShareEntity) => {
    const baseMs = share.expiresAt && new Date(share.expiresAt).getTime() > Date.now()
      ? new Date(share.expiresAt).getTime()
      : Date.now()
    const nextIso = new Date(baseMs + 7 * 24 * 60 * 60 * 1000).toISOString()
    try {
      await api.shares.update(share.id, { expiresAt: nextIso, enabled: true })
      showToast(`已为「${share.name}」续期 7 天`)
      await fetchShares()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '续期失败', 'error')
    }
  }

  const handleToggleEnabled = async (share: SubscriptionShareEntity) => {
    try {
      await api.shares.update(share.id, { enabled: !share.enabled })
      showToast(!share.enabled ? '已启用分发链接' : '已禁用分发链接')
      await fetchShares()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '操作失败', 'error')
    }
  }

  const handleRotate = async (share: SubscriptionShareEntity) => {
    if (!confirm(`确定轮换「${share.name}」的访问 Token？旧链接将立即失效。`)) return
    try {
      await api.shares.rotate(share.id)
      showToast('Token 已轮换，旧链接已失效')
      await fetchShares()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '轮换失败', 'error')
    }
  }

  const handleDelete = async (share: SubscriptionShareEntity) => {
    if (!confirm(`确定删除分发链接「${share.name}」？`)) return
    try {
      await api.shares.delete(share.id)
      showToast('已删除分发链接')
      await fetchShares()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '删除失败', 'error')
    }
  }

  return (
    <div>
      {toast && <div className={`toast toast-${toast.type}`}>{toast.text}</div>}

      {qrState && (
        <QrShareModal
          title={`${qrState.share.name} (${qrState.format === 'clash' ? 'Clash' : 'v2ray'})`}
          subtitle={`${TARGET_LABELS[qrState.share.targetType]} · ${formatExpiry(qrState.share.expiresAt)}`}
          url={qrState.format === 'clash' ? qrState.share.clashUrl : qrState.share.v2rayUrl}
          clientLinks={buildQrLinks(qrState.share, qrState.format)}
          onClose={() => setQrState(null)}
        />
      )}

      <div className="page-header">
        <div className="section-title" style={{ marginBottom: 0 }}>
          <Link2 size={22} style={{ color: 'var(--c-primary)' }} />
          订阅分发
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={fetchShares}>
            <RefreshCw size={14} />
            刷新
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}>
            <Plus size={14} />
            新建分发链接
          </button>
        </div>
      </div>

      {/* 顶部摘要卡片 */}
      <div className="grid-4" style={{ marginBottom: 20 }}>
        <div className="card" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)' }}>总分发数</div>
          <div style={{ fontSize: '1.5em', fontWeight: 700, marginTop: 4 }}>{stats.total}</div>
        </div>
        <div className="card" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)' }}>生效中</div>
          <div style={{ fontSize: '1.5em', fontWeight: 700, marginTop: 4, color: 'var(--c-success)' }}>{stats.active}</div>
        </div>
        <div className="card" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)' }}>已过期 / 耗尽</div>
          <div style={{ fontSize: '1.5em', fontWeight: 700, marginTop: 4, color: stats.invalid > 0 ? 'var(--c-danger)' : 'var(--c-text-dim)' }}>{stats.invalid}</div>
        </div>
        <div className="card" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)' }}>累计访问次数</div>
          <div style={{ fontSize: '1.5em', fontWeight: 700, marginTop: 4, color: 'var(--c-primary)' }}>{stats.visits}</div>
        </div>
      </div>

      {loading ? (
        <div className="loading">加载中...</div>
      ) : shares.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <Link2 size={42} />
            <span>暂无分发链接，点击右上角「新建分发链接」即可为不同对象生成带有效期的订阅地址</span>
          </div>
        </div>
      ) : (
        <div className="grid-cards">
          {shares.map((share) => {
            const meta = STATUS_META[share.status]
            return (
              <div
                key={share.id}
                className="card"
                style={{
                  padding: '18px 20px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                  opacity: share.status === 'active' ? 1 : 0.82
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: '1.02em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {share.name}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                      <span className="badge badge-info">{TARGET_LABELS[share.targetType]}</span>
                      <span className="badge badge-dim">{share.nodeCount ?? 0} 节点</span>
                      {share.maxNodes != null && <span className="badge badge-dim">限 {share.maxNodes}</span>}
                    </div>
                  </div>
                  <span className={`badge ${meta.cls}`}>{meta.label}</span>
                </div>

                <div style={{ fontSize: '.8em', color: 'var(--c-text-dim)', display: 'grid', gap: 4 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={13} />
                    <span>{formatExpiry(share.expiresAt)}</span>
                  </div>
                  <div>
                    访问次数：<strong>{share.accessCount}</strong> / {share.maxAccessCount ?? '不限'}
                    {share.lastAccessAt && (
                      <span style={{ marginLeft: 8 }}>
                        · 最近 {new Date(share.lastAccessAt).toLocaleString('zh-CN')}
                      </span>
                    )}
                  </div>
                  {share.note && (
                    <div style={{ color: 'var(--c-text)', opacity: 0.82 }}>备注：{share.note}</div>
                  )}
                </div>

                {/* 链接区 */}
                {[
                  { label: 'Clash / Mihomo', format: 'clash' as const, url: share.clashUrl, cls: 'badge-info' },
                  { label: 'v2rayN / Shadowrocket', format: 'v2ray' as const, url: share.v2rayUrl, cls: 'badge-warning' }
                ].map(({ label, format, url, cls }) => {
                  const key = `${share.id}_${format}`
                  return (
                    <div
                      key={format}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '9px 11px',
                        borderRadius: 9,
                        background: 'var(--c-surface-muted)',
                        border: '1px solid var(--c-border)'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <span className={`badge ${cls}`}>{label}</span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button type="button" className="btn btn-primary btn-xs" onClick={() => handleCopy(url, `${share.name} (${format})`, key)}>
                            {copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
                            {copiedKey === key ? '已复制' : '复制'}
                          </button>
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrState({ share, format })}>
                            <QrCode size={12} />
                            扫码
                          </button>
                        </div>
                      </div>
                      <div
                        style={{
                          fontSize: '.75em',
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                          color: 'var(--c-text-dim)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                        title={url}
                      >
                        {url}
                      </div>
                    </div>
                  )
                })}

                {/* 操作按钮 */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 2 }}>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleExtend7Days(share)}>
                    <CalendarPlus size={12} />
                    +7天续期
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => openEditModal(share)}>
                    <Edit3 size={12} />
                    编辑
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleToggleEnabled(share)}>
                    <Power size={12} />
                    {share.enabled ? '禁用' : '启用'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRotate(share)}>
                    <RotateCcw size={12} />
                    轮换 Token
                  </button>
                  <button type="button" className="btn btn-danger btn-xs" onClick={() => handleDelete(share)}>
                    <Trash2 size={12} />
                    删除
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 新建 / 编辑弹窗 */}
      {modalOpen && (
        <div
          onClick={() => setModalOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--c-overlay)',
            zIndex: 120,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            backdropFilter: 'blur(2px)'
          }}
        >
          <div
            className="card"
            onClick={(e) => e.stopPropagation()}
            style={{ width: '100%', maxWidth: 520, maxHeight: '90vh', overflowY: 'auto', padding: '22px 24px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <div style={{ fontWeight: 700, fontSize: '1.1em' }}>
                {editing ? '编辑分发链接' : '新建分发链接'}
              </div>
              <button type="button" className="btn btn-ghost btn-icon" onClick={() => setModalOpen(false)} aria-label="关闭弹窗">
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleSave} style={{ display: 'grid', gap: 14 }}>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>分发名称 *</label>
                <input
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="例如：朋友临时体验 / 手机端主力"
                  maxLength={100}
                  autoFocus
                />
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>订阅内容来源</label>
                <select value={formTarget} onChange={(e) => setFormTarget(e.target.value as ShareTargetType)}>
                  {Object.entries(TARGET_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>有效期设置</label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: formPreset === 'custom' ? 8 : 0 }}>
                  {EXPIRY_PRESETS.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      className={`btn btn-xs ${formPreset === preset.key ? 'btn-primary' : 'btn-ghost'}`}
                      onClick={() => setFormPreset(preset.key)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {formPreset === 'custom' && (
                  <input
                    type="datetime-local"
                    value={formCustomExpiry}
                    onChange={(e) => setFormCustomExpiry(e.target.value)}
                  />
                )}
              </div>

              <div className="grid-2">
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label>最大节点数 (留空不限)</label>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    value={formMaxNodes}
                    onChange={(e) => setFormMaxNodes(e.target.value)}
                    placeholder="不限"
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label>最大访问次数 (留空不限)</label>
                  <input
                    type="number"
                    min={1}
                    max={1000000}
                    value={formMaxAccess}
                    onChange={(e) => setFormMaxAccess(e.target.value)}
                    placeholder="不限"
                  />
                </div>
              </div>

              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '.9em' }}>
                  <input type="checkbox" checked={formSmartTemplate} onChange={(e) => setFormSmartTemplate(e.target.checked)} />
                  Clash 智能分流模板
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '.9em' }}>
                  <input type="checkbox" checked={formEnabled} onChange={(e) => setFormEnabled(e.target.checked)} />
                  立即启用
                </label>
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>备注 (仅后台可见)</label>
                <input
                  type="text"
                  value={formNote}
                  onChange={(e) => setFormNote(e.target.value)}
                  placeholder="可选，记录用途或分发对象"
                  maxLength={500}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn btn-ghost" onClick={() => setModalOpen(false)}>取消</button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? '保存中...' : (editing ? '保存修改' : '立即创建')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
