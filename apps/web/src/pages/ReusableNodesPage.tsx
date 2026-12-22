import React, { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Download, QrCode, RefreshCw, Star, Trash2 } from 'lucide-react'
import { api } from '../api'
import { QrShareModal } from '../components/QrShareModal'
import type { ReusableNodeEntity, UnlockPlatform } from '../types'

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fallback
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

export function ReusableNodesPage() {
  const [nodes, setNodes] = useState<ReusableNodeEntity[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [jumpPage, setJumpPage] = useState('1')
  const [pageSize] = useState(50)
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState({
    keepForReprobe: '',
    country: ''
  })
  const [message, setMessage] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [qrNode, setQrNode] = useState<ReusableNodeEntity | null>(null)
  const [sort, setSort] = useState('')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')

  const showToast = (msg: string) => {
    setMessage(msg)
    setTimeout(() => setMessage(null), 2200)
  }

  const fetchPool = useCallback(async () => {
    setLoading(true)
    try {
      const params: Record<string, string | number> = { page, pageSize }
      if (filters.keepForReprobe) params.keepForReprobe = filters.keepForReprobe
      if (filters.country) params.country = filters.country.trim()
      if (sort) {
        params.sort = sort
        params.order = sortOrder
      }
      const result = await api.reusableNodes.list(params)
      setNodes(result.items)
      setTotal(result.total)
    } finally {
      setLoading(false)
    }
  }, [page, pageSize, filters, sort, sortOrder])

  useEffect(() => {
    fetchPool()
  }, [fetchPool])

  useEffect(() => {
    setJumpPage(String(page))
  }, [page])

  const handleToggle = async (node: ReusableNodeEntity) => {
    try {
      await api.reusableNodes.patch(node.poolId, !node.keepForReprobe)
      showToast(node.keepForReprobe ? '已取消保留' : '已标记保留')
      fetchPool()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '操作失败')
    }
  }

  const handleDelete = async (node: ReusableNodeEntity) => {
    if (!confirm(`确定从优质池删除 "${node.displayName}"？`)) return
    try {
      await api.reusableNodes.delete(node.poolId)
      showToast('已删除')
      fetchPool()
    } catch (e) {
      showToast(e instanceof Error ? e.message : '删除失败')
    }
  }

  const handleRecheck = async (node: ReusableNodeEntity) => {
    try {
      await api.reusableNodes.recheck(node.poolId)
      showToast('已发起重新检测')
    } catch (e) {
      showToast(e instanceof Error ? e.message : '检测失败')
    }
  }

  const handleCopyNode = async (node: ReusableNodeEntity) => {
    if (!node.shareUri) {
      showToast('该协议暂不支持导出单节点 URI')
      return
    }
    await copyText(node.shareUri)
    setCopiedId(node.poolId)
    showToast('已复制节点分享链接')
    setTimeout(() => setCopiedId(null), 1500)
  }

  const totalPages = Math.ceil(total / pageSize)
  const goToPage = () => {
    const next = Math.min(Math.max(Number(jumpPage) || 1, 1), Math.max(totalPages, 1))
    setPage(next)
    setJumpPage(String(next))
  }

  const toggleSort = (col: string) => {
    if (sort === col) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')
    } else {
      setSort(col)
      setSortOrder(col === 'latency_ms' ? 'asc' : 'desc')
    }
    setPage(1)
  }

  const sortArrow = (col: string) => {
    if (sort !== col) return <span style={{ opacity: 0.25, marginLeft: 2 }}>↕</span>
    return <span style={{ marginLeft: 2 }}>{sortOrder === 'asc' ? '↑' : '↓'}</span>
  }

  const handleExport = (format: string) => {
    const params: Record<string, string | number | undefined> = {}
    if (filters.keepForReprobe) params.keepForReprobe = filters.keepForReprobe
    if (filters.country) params.country = filters.country.trim()
    window.open(api.reusableNodes.exportUrl(params, format), '_blank')
  }

  const reasonBadge = (reason: string) => {
    const map: Record<string, { label: string; cls: string }> = {
      speed_10mbps_plus: { label: '>10MB/s', cls: 'badge-success' },
      speed_3mbps_plus: { label: '>3MB/s', cls: 'badge-success' },
      low_latency: { label: '低延迟', cls: 'badge-info' },
      unlock_openai: { label: 'AI', cls: 'badge-info' },
      unlock_youtube: { label: 'YT', cls: 'badge-info' },
      unlock_netflix: { label: 'NF', cls: 'badge-info' },
      unlock_disney: { label: 'D+', cls: 'badge-info' },
      unlock_success: { label: '解锁', cls: 'badge-info' },
      alive_recheck: { label: '存活', cls: 'badge-dim' },
      history_recheck: { label: '历史', cls: 'badge-dim' },
      manual_pin: { label: '手动', cls: 'badge-info' },
      manual_unpin: { label: '已取消', cls: 'badge-dim' },
      temporary_recheck: { label: '临时', cls: 'badge-dim' }
    }
    const c = map[reason]
    if (!c) return null
    return <span key={reason} className={`badge ${c.cls}`}>{c.label}</span>
  }

  const renderAliveState = (node: ReusableNodeEntity) => {
    if (node.alive) return <span className="badge badge-success">活跃</span>
    return (
      <span className="badge badge-warning" title="偶发测活未通过，已自动保留等待下次复检恢复（暂不导出）">
        复检宽限 ({node.aliveFailStreak})
      </span>
    )
  }

  const renderUnlocks = (node: ReusableNodeEntity) => {
    const platforms: UnlockPlatform[] = ['openai', 'netflix', 'disney', 'youtube']
    const active = platforms.filter((p) => node.unlock?.[p]?.available)
    if (!active.length) return null
    return active.map((p) => (
      <span key={p} className="badge badge-success">
        {p === 'openai' ? 'AI' : p === 'netflix' ? 'NF' : p === 'disney' ? 'D+' : 'YT'}
      </span>
    ))
  }

  return (
    <div>
      {message && <div className="toast toast-success">{message}</div>}

      {qrNode?.shareUri && (
        <QrShareModal
          title={qrNode.displayName}
          subtitle={`质量分 ${qrNode.qualityScore} · ${qrNode.protocol.toUpperCase()} · ${qrNode.server}:${qrNode.port}`}
          url={qrNode.shareUri}
          onClose={() => setQrNode(null)}
        />
      )}

      <div className="page-header">
        <div className="section-title" style={{ marginBottom: 0 }}>
          <Star size={22} style={{ color: '#a855f7' }} />
          优质节点池 ({total} 个)
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={fetchPool}>
          <RefreshCw size={14} /> 刷新
        </button>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row">
          <div className="form-group">
            <label>保留状态</label>
            <select value={filters.keepForReprobe} onChange={(e) => { setFilters({ ...filters, keepForReprobe: e.target.value }); setPage(1) }}>
              <option value="">全部</option>
              <option value="true">已保留</option>
              <option value="false">未保留</option>
            </select>
          </div>
          <div className="form-group">
            <label>国家代码</label>
            <input
              value={filters.country}
              onChange={(e) => { setFilters({ ...filters, country: e.target.value }); setPage(1) }}
              placeholder="JP, US, SG..."
            />
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={fetchPool}>筛选</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleExport('clash')}>
            <Download size={13} /> Clash
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleExport('v2ray')}>
            <Download size={13} /> V2Ray
          </button>
        </div>
      </div>

      {loading ? (
        <div className="loading">加载中...</div>
      ) : nodes.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <Star size={42} />
            <span>暂无优质节点，运行测活/测速/解锁任务后会自动沉淀高价值节点</span>
          </div>
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="card desktop-only" style={{ padding: 0, overflowX: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>协议</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('quality_score')}>质量分{sortArrow('quality_score')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('alive')}>状态{sortArrow('alive')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('latency_ms')}>延迟{sortArrow('latency_ms')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('speed_bps')}>速度{sortArrow('speed_bps')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('country_code')}>国家{sortArrow('country_code')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('success_streak')}>成功{sortArrow('success_streak')}/失败</th>
                  <th>原因 / 解锁</th>
                  <th>下次复检</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((node) => (
                  <tr key={node.poolId} style={!node.alive ? { opacity: 0.78 } : undefined}>
                    <td style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={`原始: ${node.originalName}`}>
                      {node.displayName}
                    </td>
                    <td><span className="badge badge-info">{node.protocol}</span></td>
                    <td>
                      <span className={`badge ${node.qualityScore >= 800 ? 'badge-success' : node.qualityScore >= 500 ? 'badge-warning' : 'badge-dim'}`}>
                        {node.qualityScore}
                      </span>
                    </td>
                    <td>{renderAliveState(node)}</td>
                    <td style={{ fontSize: '.84em' }}>{node.latencyMs != null ? `${node.latencyMs}ms` : '-'}</td>
                    <td style={{ fontSize: '.84em' }}>{node.speedMBps != null ? `${node.speedMBps} MB/s` : '-'}</td>
                    <td style={{ fontSize: '.84em' }}>{node.countryName || node.countryCode || '-'}</td>
                    <td style={{ fontSize: '.84em' }}>
                      <span style={{ color: 'var(--c-success)', fontWeight: 600 }}>{node.successStreak}</span>
                      {' / '}
                      <span style={{ color: 'var(--c-danger)' }}>{node.aliveFailStreak}</span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {renderUnlocks(node)}
                        {node.poolReason ? node.poolReason.split('|').filter((r) => !r.startsWith('unlock_')).map(reasonBadge) : null}
                      </div>
                    </td>
                    <td style={{ fontSize: '.78em', color: 'var(--c-text-dim)', whiteSpace: 'nowrap' }}>
                      {node.nextRecheckAt ? new Date(node.nextRecheckAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 4 }}>
                        {node.shareUri && (
                          <>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrNode(node)} title="二维码导入">
                              <QrCode size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCopyNode(node)} title="复制分享链接">
                              {copiedId === node.poolId ? <Check size={12} color="var(--c-success)" /> : <Copy size={12} />}
                            </button>
                          </>
                        )}
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleToggle(node)}>
                          {node.keepForReprobe ? '取消' : '保留'}
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRecheck(node)}>复检</button>
                        <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--c-danger)' }} onClick={() => handleDelete(node)}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List */}
          <div className="mobile-only mobile-card-list">
            {nodes.map((node) => (
              <div key={node.poolId} className="mobile-item-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: '.95em', wordBreak: 'break-word' }}>{node.displayName}</div>
                  {renderAliveState(node)}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span className={`badge ${node.qualityScore >= 800 ? 'badge-success' : 'badge-warning'}`}>分 {node.qualityScore}</span>
                  <span className="badge badge-info">{node.protocol}</span>
                  {node.countryName && <span className="chip">{node.countryName}</span>}
                  {node.latencyMs != null && <span className="chip">{node.latencyMs}ms</span>}
                  {node.speedMBps != null && <span className="chip">{node.speedMBps} MB/s</span>}
                </div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {renderUnlocks(node)}
                  {node.poolReason ? node.poolReason.split('|').filter((r) => !r.startsWith('unlock_')).map(reasonBadge) : null}
                </div>
                <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)' }}>
                  连续成功 {node.successStreak} · 失败计数 {node.aliveFailStreak}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 6, borderTop: '1px solid var(--c-border)' }}>
                  {node.shareUri && (
                    <>
                      <button type="button" className="btn btn-primary btn-xs" onClick={() => setQrNode(node)}>
                        <QrCode size={12} /> 二维码
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCopyNode(node)}>
                        <Copy size={12} /> 复制
                      </button>
                    </>
                  )}
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleToggle(node)}>
                    {node.keepForReprobe ? '取消保留' : '保留'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRecheck(node)}>复检</button>
                  <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--c-danger)' }} onClick={() => handleDelete(node)}>删除</button>
                </div>
              </div>
            ))}
          </div>

          {totalPages > 1 && (
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 16, flexWrap: 'wrap', alignItems: 'center' }}>
              <button type="button" className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
              <span style={{ padding: '4px 10px', fontSize: '.88em', color: 'var(--c-text-dim)' }}>{page} / {totalPages}</span>
              <button type="button" className="btn btn-ghost btn-sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>下一页</button>
              <input
                type="number"
                min={1}
                max={totalPages}
                value={jumpPage}
                onChange={(e) => setJumpPage(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') goToPage() }}
                style={{ width: 76, padding: '5px 8px', fontSize: '.85em' }}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={goToPage}>跳页</button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
