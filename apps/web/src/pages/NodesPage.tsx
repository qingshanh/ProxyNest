import React, { useCallback, useEffect, useState } from 'react'
import { Activity, Check, Copy, Download, Gauge, QrCode, Server, ShieldAlert, Trash2 } from 'lucide-react'
import { api } from '../api'
import { QrShareModal } from '../components/QrShareModal'
import type { DedupeMode, NodeEntity, ProxyProtocol, UnlockPlatform } from '../types'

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

export function NodesPage() {
  const [nodes, setNodes] = useState<NodeEntity[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [jumpPage, setJumpPage] = useState('1')
  const [pageSize] = useState(50)
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState({
    alive: '',
    protocol: '',
    country: '',
    unlock: '',
    minSpeedMBps: ''
  })
  const [dedupeMode, setDedupeMode] = useState<DedupeMode>('endpoint')
  const [message, setMessage] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [qrNode, setQrNode] = useState<NodeEntity | null>(null)
  const [sort, setSort] = useState('')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')

  const fetchNodes = useCallback(async () => {
    setLoading(true)
    try {
      const params: Record<string, string | number> = { page, pageSize }
      if (filters.alive) params.alive = filters.alive
      if (filters.protocol) params.protocol = filters.protocol
      if (filters.country) params.country = filters.country.trim()
      if (filters.unlock) params.unlock = filters.unlock
      if (filters.minSpeedMBps) params.minSpeedMBps = Number(filters.minSpeedMBps)
      if (sort) {
        params.sort = sort
        params.order = sortOrder
      }
      const result = await api.nodes.list(params)
      setNodes(result.items)
      setTotal(result.total)
    } finally {
      setLoading(false)
    }
  }, [page, pageSize, filters, sort, sortOrder])

  useEffect(() => {
    fetchNodes()
  }, [fetchNodes])

  useEffect(() => {
    setJumpPage(String(page))
  }, [page])

  const showMessage = (text: string) => {
    setMessage(text)
    setTimeout(() => setMessage(null), 2400)
  }

  const handleDelete = async (node: NodeEntity) => {
    if (!confirm(`确定删除节点 "${node.displayName}"？`)) return
    try {
      await api.nodes.delete(node.id)
      await fetchNodes()
    } catch (e) {
      alert(e instanceof Error ? e.message : '删除失败')
    }
  }

  const handleDedupe = async () => {
    if (!confirm(`确定使用 "${dedupeMode}" 策略去重？此操作不可撤销。`)) return
    try {
      const result = await api.nodes.dedupe(dedupeMode)
      showMessage(`去重完成：${result.before} → ${result.after}，移除 ${result.removed} 个`)
      await fetchNodes()
    } catch (e) {
      alert(e instanceof Error ? e.message : '去重失败')
    }
  }

  const handleRecheck = async (node: NodeEntity) => {
    try {
      await api.nodes.recheck(node.id)
      showMessage('已提交单节点测活任务')
    } catch (e) {
      showMessage(e instanceof Error ? e.message : '测活任务提交失败')
    }
  }

  const handleSpeedtest = async (node: NodeEntity) => {
    try {
      await api.nodes.speedtest(node.id)
      showMessage('已提交单节点测速任务')
    } catch (e) {
      showMessage(e instanceof Error ? e.message : '测速任务提交失败')
    }
  }

  const handleCopyNode = async (node: NodeEntity) => {
    if (!node.shareUri) {
      showMessage('该协议暂不支持导出单节点 URI')
      return
    }
    await copyText(node.shareUri)
    setCopiedId(node.id)
    showMessage('已复制节点分享链接')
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
    if (filters.alive) params.alive = filters.alive
    if (filters.protocol) params.protocol = filters.protocol
    if (filters.country) params.country = filters.country.trim()
    if (filters.unlock) params.unlock = filters.unlock
    if (filters.minSpeedMBps) params.minSpeedMBps = Number(filters.minSpeedMBps)
    window.open(api.nodes.exportUrl(params, format), '_blank')
  }

  const protocols: ProxyProtocol[] = [
    'vmess', 'vless', 'trojan', 'ss', 'ssr', 'hysteria2', 'hysteria', 'tuic', 'snell', 'http', 'socks5', 'anytls', 'wireguard'
  ]
  const unlockPlatforms: UnlockPlatform[] = ['openai', 'youtube', 'netflix', 'disney']
  const dedupeDescriptions: Record<DedupeMode, string> = {
    strict_uri: '严格匹配完整 URI 或完整配置，最保守。',
    normalized_config: '按核心连接参数去重（已忽略 Reality 轮换参数）。',
    endpoint: '按协议 + 地址 + 端口去重，力度更大，默认策略。',
    exit_ip_after_alive: '测活后按出口 IP 和国家辅助去重。'
  }

  const renderUnlockBadges = (node: NodeEntity) => {
    const items = unlockPlatforms.filter((p) => node.unlock[p]?.available)
    if (!items.length) return <span style={{ color: 'var(--c-text-dim)' }}>-</span>
    return (
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        {items.map((p) => (
          <span key={p} className="badge badge-success" title={node.unlock[p]?.detail || p}>
            {p === 'openai' ? 'AI' : p === 'youtube' ? 'YT' : p === 'netflix' ? 'NF' : 'D+'}
            {node.unlock[p]?.region ? `:${node.unlock[p]?.region}` : ''}
          </span>
        ))}
      </div>
    )
  }

  return (
    <div>
      {message && <div className="toast toast-success">{message}</div>}

      {qrNode?.shareUri && (
        <QrShareModal
          title={qrNode.displayName}
          subtitle={`${qrNode.protocol.toUpperCase()} · ${qrNode.server}:${qrNode.port}${qrNode.countryName ? ` · ${qrNode.countryName}` : ''}`}
          url={qrNode.shareUri}
          onClose={() => setQrNode(null)}
        />
      )}

      <div className="page-header">
        <div className="section-title" style={{ marginBottom: 0 }}>
          <Server size={22} style={{ color: 'var(--c-primary)' }} />
          节点池 ({total} 个)
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={dedupeMode} onChange={(e) => setDedupeMode(e.target.value as DedupeMode)} style={{ fontSize: '.85em' }}>
            <option value="strict_uri">严格 URI 去重</option>
            <option value="normalized_config">标准化配置去重</option>
            <option value="endpoint">协议+IP+端口去重</option>
            <option value="exit_ip_after_alive">出口 IP 去重</option>
          </select>
          <button type="button" className="btn btn-danger btn-sm" onClick={handleDedupe}>执行去重</button>
        </div>
      </div>

      <div style={{ color: 'var(--c-text-dim)', fontSize: '.83em', marginBottom: 12 }}>
        {dedupeDescriptions[dedupeMode]}
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row">
          <div className="form-group">
            <label>存活状态</label>
            <select value={filters.alive} onChange={(e) => { setFilters({ ...filters, alive: e.target.value }); setPage(1) }}>
              <option value="">全部</option>
              <option value="true">存活</option>
              <option value="false">未存活</option>
            </select>
          </div>
          <div className="form-group">
            <label>协议</label>
            <select value={filters.protocol} onChange={(e) => { setFilters({ ...filters, protocol: e.target.value }); setPage(1) }}>
              <option value="">全部</option>
              {protocols.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label>国家代码</label>
            <input
              value={filters.country}
              onChange={(e) => { setFilters({ ...filters, country: e.target.value }); setPage(1) }}
              placeholder="JP, US, HK..."
            />
          </div>
          <div className="form-group">
            <label>解锁平台</label>
            <select value={filters.unlock} onChange={(e) => { setFilters({ ...filters, unlock: e.target.value }); setPage(1) }}>
              <option value="">全部</option>
              {unlockPlatforms.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label>最低速度 MB/s</label>
            <input
              type="number"
              value={filters.minSpeedMBps}
              onChange={(e) => { setFilters({ ...filters, minSpeedMBps: e.target.value }); setPage(1) }}
              placeholder="3"
            />
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={fetchNodes}>筛选</button>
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
            <Server size={42} />
            <span>暂无符合条件的节点</span>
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
                  <th>入口地址</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('alive')}>存活{sortArrow('alive')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('latency_ms')}>延迟{sortArrow('latency_ms')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('speed_bps')}>速度{sortArrow('speed_bps')}</th>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('country_code')}>国家{sortArrow('country_code')}</th>
                  <th>出口 IP</th>
                  <th>解锁</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((node) => (
                  <tr key={node.id}>
                    <td style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={`原始: ${node.originalName}`}>
                      {node.displayName}
                      {node.security?.risk === 'suspicious' && (
                        <ShieldAlert size={13} color="var(--c-danger)" style={{ marginLeft: 5, verticalAlign: 'middle' }} />
                      )}
                    </td>
                    <td><span className="badge badge-info">{node.protocol}</span></td>
                    <td style={{ fontSize: '.82em', fontFamily: 'monospace' }}>{node.server}:{node.port}</td>
                    <td>
                      <span className={`badge ${node.alive ? 'badge-success' : 'badge-dim'}`}>
                        {node.alive ? '活' : '死'}
                      </span>
                    </td>
                    <td style={{ fontSize: '.84em' }}>{node.latencyMs != null ? `${node.latencyMs}ms` : '-'}</td>
                    <td style={{ fontSize: '.84em', fontWeight: node.speedQualified ? 600 : 400, color: node.speedQualified ? 'var(--c-success)' : undefined }}>
                      {node.speedMBps != null ? `${node.speedMBps} MB/s` : '-'}
                    </td>
                    <td style={{ fontSize: '.84em' }}>{node.countryName || node.countryCode || '-'}</td>
                    <td style={{ fontSize: '.82em', color: 'var(--c-text-dim)', fontFamily: 'monospace' }}>{node.exitIp || '-'}</td>
                    <td>{renderUnlockBadges(node)}</td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 4 }}>
                        {node.shareUri && (
                          <>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setQrNode(node)} title="二维码导入">
                              <QrCode size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCopyNode(node)} title="复制分享链接">
                              {copiedId === node.id ? <Check size={12} color="var(--c-success)" /> : <Copy size={12} />}
                            </button>
                          </>
                        )}
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRecheck(node)} title="测活">
                          <Activity size={12} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleSpeedtest(node)} title="测速">
                          <Gauge size={12} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--c-danger)' }} onClick={() => handleDelete(node)} title="删除">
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
              <div key={node.id} className="mobile-item-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: '.95em', wordBreak: 'break-word' }}>{node.displayName}</div>
                  <span className={`badge ${node.alive ? 'badge-success' : 'badge-dim'}`}>{node.alive ? '存活' : '未存活'}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span className="badge badge-info">{node.protocol}</span>
                  {node.countryName && <span className="chip">{node.countryName}</span>}
                  {node.latencyMs != null && <span className="chip">{node.latencyMs}ms</span>}
                  {node.speedMBps != null && <span className="chip">{node.speedMBps} MB/s</span>}
                </div>
                <div style={{ fontSize: '.78em', color: 'var(--c-text-dim)', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                  入口: {node.server}:{node.port} {node.exitIp ? `· 出口: ${node.exitIp}` : ''}
                </div>
                {renderUnlockBadges(node)}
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
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRecheck(node)}>测活</button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleSpeedtest(node)}>测速</button>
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
