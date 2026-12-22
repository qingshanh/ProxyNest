import crypto from 'node:crypto'
import YAML from 'yaml'
import type { NodeEntity, NormalizedNode, ParseResult, ProxyProtocol } from './types'
import { newId } from './utils'

const protocolAliases: Record<string, ProxyProtocol> = {
  vmess: 'vmess',
  vless: 'vless',
  trojan: 'trojan',
  ss: 'ss',
  ssr: 'ssr',
  shadowsocks: 'ss',
  shadowsocksr: 'ssr',
  hysteria2: 'hysteria2',
  hy2: 'hysteria2',
  hysteria: 'hysteria',
  tuic: 'tuic',
  snell: 'snell',
  http: 'http',
  https: 'http',
  socks: 'socks5',
  socks5: 'socks5',
  anytls: 'anytls',
  wireguard: 'wireguard',
  wg: 'wireguard'
}

type ParseOptions = {
  maxNodes?: number
}

type ClashExportOptions = {
  smartTemplate?: boolean
}

type CandidateResult = {
  items: string[]
  truncated: boolean
}

type NodeListResult = {
  nodes: NormalizedNode[]
  truncated: boolean
}

const REALITY_ROTATING_OPTS = new Set(['short-id', 'spider-x', 'spiderX', 'spider_x'])
const INFO_NODE_PATTERN = /剩余流量|套餐到期|过期时间|距离下次重置|官网|购买订阅|到期时间|Traffic|Expire|Reset/i
const BOGUS_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', '::1', 'example.com'])

const URI_SCHEME_PATTERN =
  /^(vmess|vless|trojan|ss|ssr|hysteria2|hy2|hysteria|tuic|socks|socks5|http|https|anytls|wireguard|wg):\/\//i

const stripBom = (value: string): string => value.replace(/^\uFEFF/, '')

const normalizeServerHost = (server: string): string => {
  const trimmed = server.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

const isValidPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535

const isInfoPseudoNode = (name: string, server: string): boolean => {
  const host = server.toLowerCase()
  if (BOGUS_HOSTS.has(host)) return true
  if (INFO_NODE_PATTERN.test(name) && (/^(1\.1\.1\.1|8\.8\.8\.8|127\.|0\.)/.test(host) || !host.includes('.'))) {
    return true
  }
  return false
}

const looksLikeHtmlErrorPage = (content: string): boolean => {
  const sample = content.slice(0, 2048).trim().toLowerCase()
  if (!sample) return false
  if (sample.includes('proxies:')) return false
  if (/(vmess|vless|trojan|ss|ssr|hysteria2|hy2|tuic|anytls):\/\//i.test(sample)) return false
  return (
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    /<html[\s>]/i.test(sample) && (/<title>|<body|cloudflare|attention required|just a moment/i.test(sample))
  )
}

/**
 * Parse a Clash YAML, JSON (sing-box / xray / netch), base64/base64url, or URI list subscription.
 */
export const parseSubscriptionContent = (content: string, sourceId: string, options: ParseOptions = {}): ParseResult => {
  const maxNodes = Math.max(1, Math.floor(options.maxNodes ?? Number.MAX_SAFE_INTEGER))
  const normalized = stripBom(content).trim()
  if (!normalized || looksLikeHtmlErrorPage(normalized)) {
    return { format: 'unknown', nodes: [], typeSummary: {}, truncated: false }
  }

  const yamlResult = parseClashYaml(normalized, sourceId, maxNodes)
  const yamlNodes = yamlResult.nodes
  let remaining = Math.max(0, maxNodes - yamlNodes.length)

  const jsonResult = remaining > 0 ? parseJsonSubscription(normalized, sourceId, remaining) : { nodes: [], truncated: false }
  const jsonNodes = jsonResult.nodes
  remaining = Math.max(0, remaining - jsonNodes.length)

  const textCandidates = remaining > 0
    ? collectTextCandidates(normalized, remaining)
    : { items: [], truncated: yamlNodes.length + jsonNodes.length > 0 }
  const uriNodes = textCandidates.items.flatMap((line) => {
    const parsed = parseUriNode(line, sourceId)
    return parsed ? [parsed] : []
  })

  const nodes = mergeParsedNodes([...yamlNodes, ...jsonNodes, ...uriNodes])
  const typeSummary = nodes.reduce<Record<string, number>>((acc, node) => {
    acc[node.protocol] = (acc[node.protocol] ?? 0) + 1
    return acc
  }, {})

  const hasYamlOrJson = yamlNodes.length > 0 || jsonNodes.length > 0
  const format = hasYamlOrJson && uriNodes.length > 0
    ? 'mixed'
    : hasYamlOrJson
      ? 'clash'
      : uriNodes.length > 0
        ? 'v2ray'
        : 'unknown'

  return {
    format,
    nodes,
    typeSummary,
    truncated: yamlResult.truncated || jsonResult.truncated || textCandidates.truncated
  }
}

/**
 * Convert a single NodeEntity into a standard shareable proxy URI for QR code or v2rayN/Shadowrocket import.
 */
export const toShareUri = (node: NodeEntity): string | null => {
  if (node.rawUri) {
    return renameUri(node.rawUri, node.displayName)
  }
  return clashToUri(node)
}

/**
 * Export nodes into a base64-encoded v2rayN/v2rayNG subscription string.
 */
export const exportV2raySubscription = (nodes: NodeEntity[]): string => {
  const lines = nodes
    .map((node) => toShareUri(node))
    .filter((line): line is string => Boolean(line))
  return Buffer.from(lines.join('\n'), 'utf8').toString('base64')
}

const makeUniqueProxyName = (desired: string, used: Set<string>): string => {
  const base = (desired || 'node').trim() || 'node'
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let idx = 2
  while (used.has(`${base} #${idx}`)) idx += 1
  const candidate = `${base} #${idx}`
  used.add(candidate)
  return candidate
}

const regionFlag = (code: string): string => {
  if (!/^[A-Z]{2}$/.test(code)) return '🌐'
  return String.fromCodePoint(...code.split('').map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65))
}

/**
 * Export nodes into a Clash/Mihomo YAML subscription, optionally with smart proxy groups and routing rules.
 */
export const exportClashSubscription = (nodes: NodeEntity[], options: ClashExportOptions = {}): string => {
  const usedNames = new Set<string>()
  const entries: Array<{ proxy: Record<string, unknown>; node: NodeEntity; name: string }> = []

  for (const node of nodes) {
    const rawProxy = toClashProxy(node)
    if (!rawProxy) continue
    const uniqueName = makeUniqueProxyName(String(rawProxy.name || node.displayName), usedNames)
    rawProxy.name = uniqueName
    entries.push({ proxy: rawProxy, node, name: uniqueName })
  }

  const proxies = entries.map((item) => item.proxy)
  const names = entries.map((item) => item.name)

  if (!options.smartTemplate || names.length === 0) {
    return YAML.stringify({
      port: 7890,
      'socks-port': 7891,
      'allow-lan': true,
      mode: 'rule',
      'log-level': 'info',
      proxies,
      'proxy-groups': [
        {
          name: 'ProxyNest',
          type: 'select',
          proxies: names.length ? names : ['DIRECT']
        }
      ],
      rules: ['MATCH,ProxyNest']
    })
  }

  const regionBuckets = new Map<string, { label: string; count: number; names: string[] }>()
  for (const entry of entries) {
    const code = (entry.node.countryCode || '').toUpperCase()
    const countryLabel = entry.node.countryName || (code ? code : '其他地区')
    const key = code || countryLabel
    const groupTitle = code ? `${regionFlag(code)} ${countryLabel}` : `🌐 ${countryLabel}`
    const bucket = regionBuckets.get(key)
    if (bucket) {
      bucket.count += 1
      bucket.names.push(entry.name)
    } else {
      regionBuckets.set(key, { label: groupTitle, count: 1, names: [entry.name] })
    }
  }

  const regionGroups = [...regionBuckets.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)
    .map((bucket) => ({
      name: bucket.label,
      type: 'url-test',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      tolerance: 50,
      proxies: bucket.names
    }))

  const openaiNodes = entries
    .filter((entry) => entry.node.unlock?.openai?.available)
    .map((entry) => entry.name)
  const streamingNodes = entries
    .filter((entry) =>
      entry.node.unlock?.netflix?.available ||
      entry.node.unlock?.disney?.available ||
      entry.node.unlock?.youtube?.available
    )
    .map((entry) => entry.name)

  const regionGroupNames = regionGroups.map((group) => group.name)
  const proxyGroups: Array<Record<string, unknown>> = [
    {
      name: '🚀 节点选择',
      type: 'select',
      proxies: ['♻️ 自动选择', '⚡ 故障转移', ...regionGroupNames, ...names]
    },
    {
      name: '♻️ 自动选择',
      type: 'url-test',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      tolerance: 50,
      proxies: names
    },
    {
      name: '⚡ 故障转移',
      type: 'fallback',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      proxies: names
    },
    {
      name: '🤖 OpenAI',
      type: 'select',
      proxies: openaiNodes.length ? [...openaiNodes, '🚀 节点选择', ...regionGroupNames] : ['🚀 节点选择', ...regionGroupNames, ...names]
    },
    {
      name: '🎬 流媒体',
      type: 'select',
      proxies: streamingNodes.length ? [...streamingNodes, '🚀 节点选择', ...regionGroupNames] : ['🚀 节点选择', ...regionGroupNames, ...names]
    },
    ...regionGroups
  ]

  const rules = [
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,::1/128,DIRECT,no-resolve',
    'IP-CIDR,fc00::/7,DIRECT,no-resolve',
    'DOMAIN-SUFFIX,openai.com,🤖 OpenAI',
    'DOMAIN-SUFFIX,chatgpt.com,🤖 OpenAI',
    'DOMAIN-SUFFIX,oaistatic.com,🤖 OpenAI',
    'DOMAIN-SUFFIX,oaiusercontent.com,🤖 OpenAI',
    'DOMAIN-SUFFIX,claude.ai,🤖 OpenAI',
    'DOMAIN-SUFFIX,anthropic.com,🤖 OpenAI',
    'DOMAIN-SUFFIX,netflix.com,🎬 流媒体',
    'DOMAIN-SUFFIX,nflxvideo.net,🎬 流媒体',
    'DOMAIN-SUFFIX,disneyplus.com,🎬 流媒体',
    'DOMAIN-SUFFIX,bamgrid.com,🎬 流媒体',
    'DOMAIN-SUFFIX,youtube.com,🎬 流媒体',
    'DOMAIN-SUFFIX,googlevideo.com,🎬 流媒体',
    'DOMAIN-SUFFIX,cn,DIRECT',
    'DOMAIN-SUFFIX,baidu.com,DIRECT',
    'DOMAIN-SUFFIX,qq.com,DIRECT',
    'DOMAIN-SUFFIX,weixin.qq.com,DIRECT',
    'DOMAIN-SUFFIX,taobao.com,DIRECT',
    'DOMAIN-SUFFIX,tmall.com,DIRECT',
    'DOMAIN-SUFFIX,jd.com,DIRECT',
    'DOMAIN-SUFFIX,bilibili.com,DIRECT',
    'DOMAIN-SUFFIX,zhihu.com,DIRECT',
    'DOMAIN-SUFFIX,163.com,DIRECT',
    'DOMAIN-SUFFIX,aliyuncs.com,DIRECT',
    'DOMAIN-SUFFIX,mi.com,DIRECT',
    'DOMAIN-SUFFIX,huawei.com,DIRECT',
    'DOMAIN-SUFFIX,douyin.com,DIRECT',
    'DOMAIN-SUFFIX,weibo.com,DIRECT',
    'MATCH,🚀 节点选择'
  ]

  return YAML.stringify({
    'mixed-port': 7890,
    'allow-lan': true,
    mode: 'rule',
    'log-level': 'info',
    proxies,
    'proxy-groups': proxyGroups,
    rules
  })
}

/**
 * Convert a NodeEntity or NormalizedNode into a Mihomo-compatible proxy object.
 */
export const toClashProxy = (node: NodeEntity | NormalizedNode): Record<string, unknown> | null => {
  const clash = 'clash' in node ? node.clash : null
  if (clash) {
    const clean = { ...clash, name: node.displayName } as Record<string, unknown>
    if ('dialer-proxy' in clean) delete clean['dialer-proxy']
    return clean
  }
  const rawUri = 'rawUri' in node ? node.rawUri : null
  if (!rawUri) return null
  const parsed = parseUriNode(rawUri, 'export')
  if (!parsed?.clash) return null
  return {
    ...parsed.clash,
    name: node.displayName
  }
}

const parseClashYaml = (content: string, sourceId: string, maxNodes: number): NodeListResult => {
  if (!/(?:^|\r?\n)\s*proxies\s*:/i.test(content)) return { nodes: [], truncated: false }
  try {
    const doc = YAML.parse(content) as { proxies?: unknown }
    if (!doc || !Array.isArray(doc.proxies)) return { nodes: [], truncated: false }
    const nodes: NormalizedNode[] = []
    for (const proxy of doc.proxies) {
      if (nodes.length >= maxNodes) return { nodes, truncated: true }
      if (!proxy || typeof proxy !== 'object') continue
      const item = proxy as Record<string, unknown>
      const protocol = protocolAliases[String(item.type || '').toLowerCase()] ?? 'unknown'
      const server = normalizeServerHost(String(item.server || ''))
      const port = Number(item.port || 0)
      if (!server || !isValidPort(port)) continue
      const name = String(item.name || `${server}:${port}`).trim()
      if (isInfoPseudoNode(name, server)) continue
      const clash = { ...item, name, server, port }
      const fingerprint = fingerprintConfig(protocol, clash)
      nodes.push({
        id: newId('node'),
        fingerprint,
        protocol,
        originalName: name,
        displayName: name,
        server,
        port,
        clash,
        sourceIds: [sourceId]
      })
    }
    return { nodes, truncated: false }
  } catch {
    return { nodes: [], truncated: false }
  }
}

const parseJsonSubscription = (content: string, sourceId: string, maxNodes: number): NodeListResult => {
  const trimmed = content.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { nodes: [], truncated: false }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    const nodes: NormalizedNode[] = []
    let truncated = false

    const pushNormalized = (node: NormalizedNode | null) => {
      if (!node) return
      if (nodes.length >= maxNodes) {
        truncated = true
        return
      }
      nodes.push(node)
    }

    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (truncated) break
        if (typeof entry === 'string') {
          pushNormalized(parseUriNode(entry, sourceId))
        } else if (entry && typeof entry === 'object') {
          pushNormalized(clashObjectToNormalized(entry as Record<string, unknown>, sourceId))
        }
      }
      return { nodes, truncated }
    }

    if (!parsed || typeof parsed !== 'object') return { nodes: [], truncated: false }
    const obj = parsed as Record<string, unknown>

    // sing-box or xray JSON outbounds
    if (Array.isArray(obj.outbounds)) {
      for (const outbound of obj.outbounds) {
        if (truncated) break
        if (!outbound || typeof outbound !== 'object') continue
        pushNormalized(singboxOrXrayOutboundToNormalized(outbound as Record<string, unknown>, sourceId))
      }
      return { nodes, truncated }
    }

    // Netch JSON Server list
    if (Array.isArray(obj.Server)) {
      for (const entry of obj.Server) {
        if (truncated) break
        if (!entry || typeof entry !== 'object') continue
        pushNormalized(netchServerToNormalized(entry as Record<string, unknown>, sourceId))
      }
      return { nodes, truncated }
    }

    return { nodes: [], truncated: false }
  } catch {
    return { nodes: [], truncated: false }
  }
}

const clashObjectToNormalized = (item: Record<string, unknown>, sourceId: string): NormalizedNode | null => {
  const protocol = protocolAliases[String(item.type || '').toLowerCase()] ?? 'unknown'
  const server = normalizeServerHost(String(item.server || item.add || ''))
  const port = Number(item.port || 0)
  if (!server || !isValidPort(port) || protocol === 'unknown') return null
  const name = String(item.name || item.ps || item.tag || `${server}:${port}`).trim()
  if (isInfoPseudoNode(name, server)) return null
  const clash = { ...item, type: protocol, name, server, port }
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig(protocol, clash),
    protocol,
    originalName: name,
    displayName: name,
    server,
    port,
    clash,
    sourceIds: [sourceId]
  }
}

const singboxOrXrayOutboundToNormalized = (
  outbound: Record<string, unknown>,
  sourceId: string
): NormalizedNode | null => {
  const rawType = String(outbound.type || outbound.protocol || '').toLowerCase()
  if (['direct', 'block', 'dns', 'selector', 'urltest', 'freedom', 'blackhole'].includes(rawType)) return null
  const protocol = protocolAliases[rawType]
  if (!protocol) return null
  const server = normalizeServerHost(String(outbound.server || ''))
  const port = Number(outbound.server_port || outbound.port || 0)
  if (!server || !isValidPort(port)) return null
  const name = String(outbound.tag || `${server}:${port}`).trim()
  if (isInfoPseudoNode(name, server)) return null
  const tlsObj = (outbound.tls as Record<string, unknown> | undefined) ?? undefined
  const clash: Record<string, unknown> = {
    name,
    type: protocol,
    server,
    port,
    udp: true
  }
  if (outbound.uuid) clash.uuid = String(outbound.uuid)
  if (outbound.password) clash.password = String(outbound.password)
  if (outbound.method) clash.cipher = String(outbound.method)
  if (outbound.username) clash.username = String(outbound.username)
  if (outbound.flow) clash.flow = String(outbound.flow)
  if (tlsObj?.enabled) {
    clash.tls = true
    if (tlsObj.server_name) clash.servername = String(tlsObj.server_name)
    if (tlsObj.insecure) clash['skip-cert-verify'] = true
    const reality = tlsObj.reality as Record<string, unknown> | undefined
    if (reality?.enabled) {
      clash['reality-opts'] = {
        'public-key': reality.public_key ? String(reality.public_key) : undefined,
        'short-id': reality.short_id ? String(reality.short_id) : undefined
      }
    }
  }
  const transport = outbound.transport as Record<string, unknown> | undefined
  if (transport?.type) {
    clash.network = String(transport.type)
    if (transport.type === 'ws') {
      clash['ws-opts'] = {
        path: String(transport.path || '/'),
        headers: transport.headers
      }
    } else if (transport.type === 'grpc') {
      clash['grpc-opts'] = {
        'grpc-service-name': String(transport.service_name || '')
      }
    }
  }
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig(protocol, clash),
    protocol,
    originalName: name,
    displayName: name,
    server,
    port,
    clash,
    sourceIds: [sourceId]
  }
}

const netchServerToNormalized = (entry: Record<string, unknown>, sourceId: string): NormalizedNode | null => {
  const rawType = String(entry.Type || '').toLowerCase()
  const protocol = protocolAliases[rawType]
  if (!protocol) return null
  const server = normalizeServerHost(String(entry.Hostname || ''))
  const port = Number(entry.Port || 0)
  if (!server || !isValidPort(port)) return null
  const name = String(entry.Remark || `${server}:${port}`).trim()
  if (isInfoPseudoNode(name, server)) return null
  const clash: Record<string, unknown> = {
    name,
    type: protocol,
    server,
    port,
    udp: true
  }
  if (entry.Password) clash.password = String(entry.Password)
  if (entry.EncryptMethod) clash.cipher = String(entry.EncryptMethod)
  if (entry.UserID) clash.uuid = String(entry.UserID)
  if (entry.Username) clash.username = String(entry.Username)
  if (entry.TLSSecure) clash.tls = true
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig(protocol, clash),
    protocol,
    originalName: name,
    displayName: name,
    server,
    port,
    clash,
    sourceIds: [sourceId]
  }
}

const collectTextCandidates = (content: string, maxItems: number): CandidateResult => {
  const candidates = new Set<string>()
  let truncated = false
  const addLines = (value: string) => {
    for (const rawLine of value.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith(';')) continue
      if (URI_SCHEME_PATTERN.test(line)) {
        candidates.add(line)
        if (candidates.size > maxItems) {
          truncated = true
          break
        }
      }
    }
  }
  addLines(content)
  if (!truncated && shouldTryDecodeBase64Subscription(content)) {
    const decoded = tryDecodeBase64(content)
    if (decoded) {
      addLines(decoded)
      // Handle double-base64 subscriptions occasionally seen in public pools
      if (candidates.size === 0 && shouldTryDecodeBase64Subscription(decoded)) {
        const doubleDecoded = tryDecodeBase64(decoded)
        if (doubleDecoded) addLines(doubleDecoded)
      }
    }
  }
  const items = [...candidates]
  return { items: items.slice(0, maxItems), truncated: truncated || items.length > maxItems }
}

const parseUriNode = (uri: string, sourceId: string): NormalizedNode | null => {
  const schemeEnd = uri.indexOf('://')
  if (schemeEnd <= 0) return null
  const rawScheme = uri.slice(0, schemeEnd).toLowerCase()
  const protocol = protocolAliases[rawScheme] ?? 'unknown'
  try {
    if (protocol === 'vmess') return parseVmess(uri, sourceId)
    if (protocol === 'ss') return parseShadowsocks(uri, sourceId)
    if (protocol === 'ssr') return parseShadowsocksR(uri, sourceId)
    if (protocol === 'http') return parseHttpUri(uri, sourceId)
    if (protocol === 'wireguard') return parseWireguardUri(uri, sourceId)
    if (['vless', 'trojan', 'hysteria2', 'hysteria', 'tuic', 'socks5', 'anytls'].includes(protocol)) {
      return parseUrlLike(uri, sourceId, protocol)
    }
    return null
  } catch {
    return null
  }
}

const safeDecodeURIComponent = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const parseVmess = (uri: string, sourceId: string): NormalizedNode | null => {
  const payload = uri.replace(/^vmess:\/\//i, '').trim()
  const decoded = tryDecodeBase64(payload)
  if (!decoded) return null
  const vmess = JSON.parse(decoded) as Record<string, unknown>
  const server = normalizeServerHost(String(vmess.add || ''))
  const port = Number(vmess.port || 0)
  if (!server || !isValidPort(port)) return null
  const name = String(vmess.ps || `${server}:${port}`).trim()
  if (isInfoPseudoNode(name, server)) return null

  const net = String(vmess.net || 'tcp').toLowerCase()
  const tls = ['tls', '1', 'true'].includes(String(vmess.tls || '').toLowerCase())
  const clash: Record<string, unknown> = {
    name,
    type: 'vmess',
    server,
    port,
    uuid: String(vmess.id || ''),
    alterId: Number(vmess.aid || 0),
    cipher: String(vmess.scy || 'auto'),
    tls,
    network: net,
    udp: true
  }
  if (vmess.sni || vmess.host) {
    clash.servername = String(vmess.sni || vmess.host)
  }
  if (vmess.fp) clash['client-fingerprint'] = String(vmess.fp)
  if (vmess.alpn) clash.alpn = String(vmess.alpn).split(',').map((s) => s.trim()).filter(Boolean)
  if (net === 'ws') {
    clash['ws-opts'] = {
      path: String(vmess.path || '/'),
      headers: vmess.host ? { Host: String(vmess.host) } : undefined
    }
  } else if (net === 'grpc') {
    clash['grpc-opts'] = {
      'grpc-service-name': String(vmess.path || '')
    }
  } else if (net === 'h2') {
    clash['h2-opts'] = {
      path: String(vmess.path || '/'),
      host: vmess.host ? String(vmess.host).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    }
  }
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig('vmess', clash),
    protocol: 'vmess',
    originalName: name,
    displayName: name,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const parseUrlLike = (uri: string, sourceId: string, protocol: ProxyProtocol): NormalizedNode | null => {
  const url = new URL(uri)
  const server = normalizeServerHost(url.hostname)
  const port = Number(url.port || 0)
  if (!server || !isValidPort(port)) return null
  const name = safeDecodeURIComponent(url.hash.replace(/^#/, '')).trim() || `${server}:${port}`
  if (isInfoPseudoNode(name, server)) return null

  const params = Object.fromEntries(url.searchParams.entries())
  const clash: Record<string, unknown> = {
    name,
    type: protocol,
    server,
    port,
    udp: true
  }

  if (protocol === 'vless') {
    clash.uuid = safeDecodeURIComponent(url.username)
    const security = (params.security || '').toLowerCase()
    clash.tls = security === 'tls' || security === 'reality'
    const network = (params.type || 'tcp').toLowerCase()
    clash.network = network
    if (params.sni) clash.servername = params.sni
    if (params.flow) clash.flow = params.flow
    if (params.fp) clash['client-fingerprint'] = params.fp
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.allowInsecure === '1' || params.insecure === '1') clash['skip-cert-verify'] = true

    if (network === 'ws' || network === 'httpupgrade') {
      clash['ws-opts'] = {
        path: params.path || '/',
        headers: params.host ? { Host: params.host } : undefined
      }
      if (network === 'httpupgrade') {
        clash.network = 'ws'
        ;(clash['ws-opts'] as Record<string, unknown>)['v2ray-http-upgrade'] = true
      }
    } else if (network === 'grpc') {
      clash['grpc-opts'] = {
        'grpc-service-name': params.serviceName || ''
      }
    } else if (network === 'h2') {
      clash['h2-opts'] = {
        path: params.path || '/',
        host: params.host ? [params.host] : undefined
      }
    }

    if (security === 'reality') {
      clash['reality-opts'] = {
        'public-key': params.pbk || '',
        'short-id': params.sid || ''
      }
    }
  } else if (protocol === 'trojan') {
    clash.password = safeDecodeURIComponent(url.username)
    if (params.sni) clash.sni = params.sni
    if (params.fp) clash['client-fingerprint'] = params.fp
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.allowInsecure === '1' || params.insecure === '1') clash['skip-cert-verify'] = true
    const network = (params.type || 'tcp').toLowerCase()
    if (network !== 'tcp') clash.network = network
    if (network === 'ws') {
      clash['ws-opts'] = {
        path: params.path || '/',
        headers: params.host ? { Host: params.host } : undefined
      }
    } else if (network === 'grpc') {
      clash['grpc-opts'] = {
        'grpc-service-name': params.serviceName || ''
      }
    }
  } else if (protocol === 'hysteria2') {
    clash.password = safeDecodeURIComponent(url.username || url.password || '')
    if (params.sni) clash.sni = params.sni
    if (params.obfs) clash.obfs = params.obfs
    if (params['obfs-password']) clash['obfs-password'] = params['obfs-password']
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.pinSHA256) clash.fingerprint = params.pinSHA256
    if (params.insecure === '1' || params.allowInsecure === '1') clash['skip-cert-verify'] = true
  } else if (protocol === 'hysteria') {
    clash.auth_str = safeDecodeURIComponent(url.username || params.auth || params.auth_str || '')
    clash.protocol = params.protocol || 'udp'
    if (params.obfsParam || params.obfsProtocol) clash['obfs-protocol'] = params.obfsParam || params.obfsProtocol
    if (params.obfs) clash.obfs = params.obfs
    if (params.peer || params.sni) clash.sni = params.peer || params.sni
    if (params.upmbps) clash.up = params.upmbps
    if (params.downmbps) clash.down = params.downmbps
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.insecure === '1' || params.allowInsecure === '1') clash['skip-cert-verify'] = true
  } else if (protocol === 'tuic') {
    clash.uuid = safeDecodeURIComponent(url.username)
    clash.password = safeDecodeURIComponent(url.password)
    if (params.sni) clash.sni = params.sni
    if (params.congestion_control) clash['congestion-controller'] = params.congestion_control
    if (params.udp_relay_mode) clash['udp-relay-mode'] = params.udp_relay_mode
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.disable_sni === '1') clash['disable-sni'] = true
    if (params.allow_insecure === '1' || params.insecure === '1') clash['skip-cert-verify'] = true
  } else if (protocol === 'socks5') {
    clash.type = 'socks5'
    let username = safeDecodeURIComponent(url.username)
    let password = safeDecodeURIComponent(url.password)
    if (username && !password) {
      const decodedAuth = tryDecodeBase64(username)
      if (decodedAuth && decodedAuth.includes(':')) {
        const sep = decodedAuth.indexOf(':')
        username = decodedAuth.slice(0, sep)
        password = decodedAuth.slice(sep + 1)
      }
    }
    if (username) clash.username = username
    if (password) clash.password = password
    if (params.tls === '1' || params.tls === 'true') clash.tls = true
  } else if (protocol === 'anytls') {
    clash.password = safeDecodeURIComponent(url.username)
    if (params.sni) clash.sni = params.sni
    if (params.alpn) clash.alpn = params.alpn.split(',').map((s) => s.trim()).filter(Boolean)
    if (params.insecure === '1' || params.allowInsecure === '1') clash['skip-cert-verify'] = true
  }

  return {
    id: newId('node'),
    fingerprint: fingerprintConfig(protocol, clash),
    protocol,
    originalName: name,
    displayName: name,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const parseHttpUri = (uri: string, sourceId: string): NormalizedNode | null => {
  const url = new URL(uri)
  // Avoid false-positives on web subscription URLs in plain text lists: require auth or bare proxy URI without sub-path.
  const hasAuth = Boolean(url.username || url.password)
  const hasNonRootPath = url.pathname && url.pathname !== '/'
  if (!hasAuth && (hasNonRootPath || !url.port)) return null
  const server = normalizeServerHost(url.hostname)
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!server || !isValidPort(port)) return null
  const name = safeDecodeURIComponent(url.hash.replace(/^#/, '')).trim() || `${server}:${port}`
  if (isInfoPseudoNode(name, server)) return null
  const clash: Record<string, unknown> = {
    name,
    type: 'http',
    server,
    port,
    tls: url.protocol === 'https:'
  }
  if (url.username) clash.username = safeDecodeURIComponent(url.username)
  if (url.password) clash.password = safeDecodeURIComponent(url.password)
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig('http', clash),
    protocol: 'http',
    originalName: name,
    displayName: name,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const parseWireguardUri = (uri: string, sourceId: string): NormalizedNode | null => {
  const url = new URL(uri.replace(/^wg:\/\//i, 'wireguard://'))
  const server = normalizeServerHost(url.hostname)
  const port = Number(url.port || 51820)
  if (!server || !isValidPort(port)) return null
  const name = safeDecodeURIComponent(url.hash.replace(/^#/, '')).trim() || `${server}:${port}`
  if (isInfoPseudoNode(name, server)) return null
  const params = Object.fromEntries(url.searchParams.entries())
  const clash: Record<string, unknown> = {
    name,
    type: 'wireguard',
    server,
    port,
    'private-key': safeDecodeURIComponent(url.username || params.privateKey || ''),
    'public-key': params.publicKey || params.pbk || '',
    udp: true
  }
  if (params.address) {
    const addrs = params.address.split(',').map((a) => a.trim().split('/')[0]).filter(Boolean)
    if (addrs[0]) clash.ip = addrs[0]
    if (addrs[1]) clash.ipv6 = addrs[1]
  }
  if (params.mtu) clash.mtu = Number(params.mtu) || 1420
  if (params.reserved) {
    clash.reserved = params.reserved.split(',').map((n) => Number(n.trim())).filter((n) => Number.isFinite(n))
  }
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig('wireguard', clash),
    protocol: 'wireguard',
    originalName: name,
    displayName: name,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const parseShadowsocks = (uri: string, sourceId: string): NormalizedNode | null => {
  const noScheme = uri.replace(/^ss:\/\//i, '')
  const hashIndex = noScheme.indexOf('#')
  const name = hashIndex >= 0 ? safeDecodeURIComponent(noScheme.slice(hashIndex + 1)).trim() : ''
  const body = hashIndex >= 0 ? noScheme.slice(0, hashIndex) : noScheme
  const pluginIndex = body.indexOf('?')
  const bodyWithoutParams = pluginIndex >= 0 ? body.slice(0, pluginIndex) : body
  const queryString = pluginIndex >= 0 ? body.slice(pluginIndex + 1) : ''

  let decoded = bodyWithoutParams
  if (!bodyWithoutParams.includes('@')) {
    decoded = tryDecodeBase64(bodyWithoutParams) || bodyWithoutParams
  }
  const at = decoded.lastIndexOf('@')
  if (at < 0) return null

  const methodPasswordRaw = decoded.slice(0, at)
  const endpoint = decoded.slice(at + 1)
  const colon = endpoint.lastIndexOf(':')
  if (colon < 0) return null

  const server = normalizeServerHost(endpoint.slice(0, colon))
  const port = Number(endpoint.slice(colon + 1))
  if (!server || !isValidPort(port)) return null

  let methodPassword = safeDecodeURIComponent(methodPasswordRaw)
  if (!methodPassword.includes(':')) {
    methodPassword = tryDecodeBase64(methodPassword) || methodPassword
  }
  const methodColon = methodPassword.indexOf(':')
  const cipher = methodColon >= 0 ? methodPassword.slice(0, methodColon) : 'aes-128-gcm'
  const password = methodColon >= 0 ? methodPassword.slice(methodColon + 1) : methodPassword

  const displayName = name || `${server}:${port}`
  if (isInfoPseudoNode(displayName, server)) return null

  const clash: Record<string, unknown> = {
    name: displayName,
    type: 'ss',
    server,
    port,
    cipher,
    password,
    udp: true
  }

  if (queryString) {
    const search = new URLSearchParams(queryString)
    const pluginRaw = search.get('plugin')
    if (pluginRaw) {
      const [pluginName, ...opts] = pluginRaw.split(';')
      if (pluginName === 'obfs-local' || pluginName === 'simple-obfs') {
        clash.plugin = 'obfs'
        const pluginOpts: Record<string, string> = {}
        for (const kv of opts) {
          const eq = kv.indexOf('=')
          if (eq <= 0) continue
          const k = kv.slice(0, eq)
          const v = kv.slice(eq + 1)
          if (k === 'obfs') pluginOpts.mode = v
          if (k === 'obfs-host') pluginOpts.host = v
        }
        clash['plugin-opts'] = pluginOpts
      } else if (pluginName === 'v2ray-plugin') {
        clash.plugin = 'v2ray-plugin'
        const pluginOpts: Record<string, unknown> = {}
        for (const kv of opts) {
          if (kv === 'tls') {
            pluginOpts.tls = true
            continue
          }
          const eq = kv.indexOf('=')
          if (eq <= 0) continue
          pluginOpts[kv.slice(0, eq)] = kv.slice(eq + 1)
        }
        clash['plugin-opts'] = pluginOpts
      }
    }
  }

  return {
    id: newId('node'),
    fingerprint: fingerprintConfig('ss', clash),
    protocol: 'ss',
    originalName: displayName,
    displayName,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const parseShadowsocksR = (uri: string, sourceId: string): NormalizedNode | null => {
  const payload = uri.replace(/^ssr:\/\//i, '').trim()
  const decoded = tryDecodeBase64(payload)
  if (!decoded) return null
  const [mainPart, queryPart = ''] = decoded.split('/?')
  const parts = mainPart.split(':')
  if (parts.length < 6) return null
  const passwordBase64 = parts.pop()!
  const obfs = parts.pop()!
  const cipher = parts.pop()!
  const protocol = parts.pop()!
  const port = Number(parts.pop()!)
  const server = normalizeServerHost(parts.join(':'))
  if (!server || !isValidPort(port)) return null
  const password = tryDecodeBase64(passwordBase64) ?? passwordBase64
  const params = new URLSearchParams(queryPart)
  const remarks = params.get('remarks') ? (tryDecodeBase64(params.get('remarks')!) || '') : ''
  const obfsParam = params.get('obfsparam') ? (tryDecodeBase64(params.get('obfsparam')!) || '') : ''
  const protoParam = params.get('protoparam') ? (tryDecodeBase64(params.get('protoparam')!) || '') : ''
  const name = remarks.trim() || `${server}:${port}`
  if (isInfoPseudoNode(name, server)) return null

  const clash: Record<string, unknown> = {
    name,
    type: 'ssr',
    server,
    port,
    cipher,
    password,
    protocol,
    obfs,
    'protocol-param': protoParam || undefined,
    'obfs-param': obfsParam || undefined,
    udp: true
  }
  return {
    id: newId('node'),
    fingerprint: fingerprintConfig('ssr', clash),
    protocol: 'ssr',
    originalName: name,
    displayName: name,
    server,
    port,
    rawUri: uri,
    clash,
    sourceIds: [sourceId]
  }
}

const tryDecodeBase64 = (value: string): string | null => {
  try {
    const compact = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
    if (!compact || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null
    const padded = compact.padEnd(Math.ceil(compact.length / 4) * 4, '=')
    const decoded = Buffer.from(padded, 'base64').toString('utf8')
    if (!decoded || decoded.includes('\u0000') || decoded.includes('\uFFFD')) return null
    return decoded
  } catch {
    return null
  }
}

const shouldTryDecodeBase64Subscription = (value: string): boolean => {
  if (value.includes('://')) return false
  const compact = value.replace(/\s+/g, '')
  return compact.length >= 16 && /^[A-Za-z0-9+/_=-]+$/.test(compact)
}

const mergeParsedNodes = (nodes: NormalizedNode[]): NormalizedNode[] => {
  const byFingerprint = new Map<string, NormalizedNode>()
  for (const node of nodes) {
    if (!byFingerprint.has(node.fingerprint)) {
      byFingerprint.set(node.fingerprint, node)
    }
  }
  return [...byFingerprint.values()]
}

const renameUri = (uri: string, name: string): string => {
  if (/^vmess:\/\//i.test(uri)) {
    const decoded = tryDecodeBase64(uri.replace(/^vmess:\/\//i, ''))
    if (!decoded) return uri
    try {
      const json = JSON.parse(decoded) as Record<string, unknown>
      json.ps = name
      return `vmess://${Buffer.from(JSON.stringify(json), 'utf8').toString('base64')}`
    } catch {
      return uri
    }
  }
  if (/^ssr:\/\//i.test(uri)) {
    const decoded = tryDecodeBase64(uri.replace(/^ssr:\/\//i, ''))
    if (!decoded) return uri
    const [mainPart, queryPart = ''] = decoded.split('/?')
    const params = new URLSearchParams(queryPart)
    params.set('remarks', Buffer.from(name, 'utf8').toString('base64url'))
    return `ssr://${Buffer.from(`${mainPart}/?${params.toString()}`, 'utf8').toString('base64url')}`
  }
  const hash = uri.indexOf('#')
  const base = hash >= 0 ? uri.slice(0, hash) : uri
  return `${base}#${encodeURIComponent(name)}`
}

const clashToUri = (node: NodeEntity): string | null => {
  const clash = node.clash
  if (!clash) return null
  const type = String(clash.type || node.protocol).toLowerCase()
  const server = node.server.includes(':') ? `[${node.server}]` : node.server
  const nameTag = encodeURIComponent(node.displayName)

  if (type === 'vmess') {
    const wsOpts = clash['ws-opts'] as Record<string, unknown> | undefined
    const wsHeaders = wsOpts?.headers as Record<string, unknown> | undefined
    const grpcOpts = clash['grpc-opts'] as Record<string, unknown> | undefined
    const vmess = {
      v: '2',
      ps: node.displayName,
      add: node.server,
      port: String(node.port),
      id: String(clash.uuid || ''),
      aid: String(clash.alterId || 0),
      scy: String(clash.cipher || 'auto'),
      net: String(clash.network || 'tcp'),
      type: 'none',
      host: String(wsHeaders?.Host || clash.servername || ''),
      path: String(wsOpts?.path || grpcOpts?.['grpc-service-name'] || ''),
      tls: clash.tls ? 'tls' : '',
      sni: clash.servername ? String(clash.servername) : ''
    }
    return `vmess://${Buffer.from(JSON.stringify(vmess), 'utf8').toString('base64')}`
  }

  if (type === 'ss') {
    const user = Buffer.from(`${String(clash.cipher || 'aes-128-gcm')}:${String(clash.password || '')}`, 'utf8').toString('base64url')
    return `ss://${user}@${server}:${node.port}#${nameTag}`
  }

  if (type === 'ssr') {
    const pass = Buffer.from(String(clash.password || ''), 'utf8').toString('base64url')
    const remarks = Buffer.from(node.displayName, 'utf8').toString('base64url')
    const raw = `${node.server}:${node.port}:${String(clash.protocol || 'origin')}:${String(clash.cipher || 'aes-256-cfb')}:${String(clash.obfs || 'plain')}:${pass}/?remarks=${remarks}`
    return `ssr://${Buffer.from(raw, 'utf8').toString('base64url')}`
  }

  if (type === 'trojan') {
    const qs = new URLSearchParams()
    if (clash.sni || clash.servername) qs.set('sni', String(clash.sni || clash.servername))
    if (clash.network) qs.set('type', String(clash.network))
    const wsOpts = clash['ws-opts'] as Record<string, unknown> | undefined
    if (wsOpts?.path) qs.set('path', String(wsOpts.path))
    if (clash['skip-cert-verify']) qs.set('allowInsecure', '1')
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return `trojan://${encodeURIComponent(String(clash.password || ''))}@${server}:${node.port}${query}#${nameTag}`
  }

  if (type === 'vless') {
    const qs = new URLSearchParams()
    const reality = clash['reality-opts'] as Record<string, unknown> | undefined
    qs.set('security', reality ? 'reality' : clash.tls ? 'tls' : 'none')
    if (clash.network) qs.set('type', String(clash.network))
    if (clash.flow) qs.set('flow', String(clash.flow))
    if (clash.servername || clash.sni) qs.set('sni', String(clash.servername || clash.sni))
    if (clash['client-fingerprint']) qs.set('fp', String(clash['client-fingerprint']))
    if (reality?.['public-key']) qs.set('pbk', String(reality['public-key']))
    if (reality?.['short-id']) qs.set('sid', String(reality['short-id']))
    const wsOpts = clash['ws-opts'] as Record<string, unknown> | undefined
    if (wsOpts?.path) qs.set('path', String(wsOpts.path))
    const wsHeaders = wsOpts?.headers as Record<string, unknown> | undefined
    if (wsHeaders?.Host) qs.set('host', String(wsHeaders.Host))
    const grpcOpts = clash['grpc-opts'] as Record<string, unknown> | undefined
    if (grpcOpts?.['grpc-service-name']) qs.set('serviceName', String(grpcOpts['grpc-service-name']))
    return `vless://${encodeURIComponent(String(clash.uuid || ''))}@${server}:${node.port}?${qs.toString()}#${nameTag}`
  }

  if (type === 'hysteria2' || type === 'hy2') {
    const qs = new URLSearchParams()
    if (clash.sni) qs.set('sni', String(clash.sni))
    if (clash.obfs) qs.set('obfs', String(clash.obfs))
    if (clash['obfs-password']) qs.set('obfs-password', String(clash['obfs-password']))
    if (clash['skip-cert-verify']) qs.set('insecure', '1')
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return `hysteria2://${encodeURIComponent(String(clash.password || ''))}@${server}:${node.port}${query}#${nameTag}`
  }

  if (type === 'tuic') {
    const qs = new URLSearchParams()
    if (clash.sni) qs.set('sni', String(clash.sni))
    if (clash['congestion-controller']) qs.set('congestion_control', String(clash['congestion-controller']))
    if (clash['udp-relay-mode']) qs.set('udp_relay_mode', String(clash['udp-relay-mode']))
    if (clash['skip-cert-verify']) qs.set('allow_insecure', '1')
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return `tuic://${encodeURIComponent(String(clash.uuid || ''))}:${encodeURIComponent(String(clash.password || ''))}@${server}:${node.port}${query}#${nameTag}`
  }

  if (type === 'socks5') {
    const auth = clash.username
      ? `${encodeURIComponent(String(clash.username))}:${encodeURIComponent(String(clash.password || ''))}@`
      : ''
    return `socks5://${auth}${server}:${node.port}#${nameTag}`
  }

  if (type === 'http') {
    const scheme = clash.tls ? 'https' : 'http'
    const auth = clash.username
      ? `${encodeURIComponent(String(clash.username))}:${encodeURIComponent(String(clash.password || ''))}@`
      : ''
    return `${scheme}://${auth}${server}:${node.port}#${nameTag}`
  }

  if (type === 'anytls') {
    const qs = new URLSearchParams()
    if (clash.sni) qs.set('sni', String(clash.sni))
    if (clash['skip-cert-verify']) qs.set('insecure', '1')
    const query = qs.toString() ? `?${qs.toString()}` : ''
    return `anytls://${encodeURIComponent(String(clash.password || ''))}@${server}:${node.port}${query}#${nameTag}`
  }

  if (type === 'wireguard') {
    const qs = new URLSearchParams()
    if (clash['public-key']) qs.set('publicKey', String(clash['public-key']))
    if (clash.ip) qs.set('address', String(clash.ip))
    if (clash.mtu) qs.set('mtu', String(clash.mtu))
    return `wireguard://${encodeURIComponent(String(clash['private-key'] || ''))}@${server}:${node.port}?${qs.toString()}#${nameTag}`
  }

  return null
}

const isRealityProxy = (config: Record<string, unknown>): boolean => {
  const reality = config['reality-opts']
  if (reality && typeof reality === 'object' && !Array.isArray(reality)) {
    const rec = reality as Record<string, unknown>
    return Boolean(rec['public-key'] || rec['short-id'])
  }
  return false
}

const fingerprintConfig = (protocol: ProxyProtocol, config: Record<string, unknown>): string => {
  const normalized = stripVolatileFields(config, isRealityProxy(config))
  return crypto
    .createHash('sha256')
    .update(`${protocol}:${stableStringify(normalized)}`)
    .digest('hex')
}

const stripVolatileFields = (value: Record<string, unknown>, stripRealityRotation: boolean): Record<string, unknown> => {
  const clone: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (['name', 'ps', 'remarks', 'dialer-proxy', 'udp'].includes(key)) continue
    if (stripRealityRotation && (key === 'servername' || key === 'sni')) continue
    if (item === undefined || item === null || item === '') continue
    if (stripRealityRotation && key === 'reality-opts' && typeof item === 'object' && !Array.isArray(item)) {
      const nextOpts: Record<string, unknown> = {}
      for (const [optKey, optVal] of Object.entries(item as Record<string, unknown>)) {
        if (REALITY_ROTATING_OPTS.has(optKey) || optVal === undefined || optVal === null || optVal === '') continue
        nextOpts[optKey] = optVal
      }
      clone[key] = nextOpts
      continue
    }
    clone[key] = key === 'server' && typeof item === 'string' ? item.trim().toLowerCase() : item
  }
  return clone
}

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(',')}}`
}
