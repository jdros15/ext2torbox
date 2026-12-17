const API = 'https://api.torbox.app/v1/api/'

// TorBox's published delivery domains. Never pass a credential-bearing URL to another host.
const TORBOX_HOST = /(^|\.)(torbox\.app|tb-cdn\.(cx|io|pw|sh|st|to|earth))$/

function downloadUrl(data, key) {
  const raw = typeof data === 'string' ? data : data?.url || data?.link || data?.download_url
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('TorBox returned no usable file URL. Refresh the torrent and retry.')
  }
  const trusted = TORBOX_HOST.test(url.hostname) && !url.port
  if (url.protocol === 'http:' && trusted) url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('TorBox returned an insecure file URL.')
  }
  if (!trusted && (url.href.includes(key) || url.searchParams.get('token') === key)) {
    throw new Error('Blocked a download link that would send your key outside TorBox.')
  }
  return url.href
}

function checkId(id) {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid download ID.')
}

export class TorBox {
  constructor(key) {
    if (!key) throw new Error('Connect your API key in the EXT to TorBox extension first.')
    this.key = key
  }

  async request(path, query = {}, body) {
    const url = new URL(path, API)
    const headers = {}
    if (path === 'torrents/requestdl' || path === 'torrents/requestdl/batch') query.token = this.key
    else headers.Authorization = 'Bearer ' + this.key
    url.search = new URLSearchParams(query)
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(body)
    }
    let response, result
    try {
      response = await fetch(url, {
        method: body ? 'POST' : 'GET', headers, body, credentials: 'omit',
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(25000)
      })
      result = await response.json().catch(() => null)
    } catch {
      throw new Error('TorBox did not respond. Check your connection and refresh the list.')
    }
    if (response.status === 401 || result?.error === 'BAD_TOKEN') {
      throw new Error('TorBox rejected the API key. Check it in extension settings.')
    }
    if (response.status === 429) throw new Error('TorBox rate limit reached. Try again later.')
    if (path === 'torrents/myitem' && result?.error === 'ITEM_NOT_FOUND') return null
    if (!response.ok || result?.success !== true) {
      const detail = typeof result?.detail === 'string' ? result.detail : result?.error
      const message = typeof detail === 'string' ? detail.replaceAll(this.key, '•••').slice(0, 180) : ''
      throw new Error(message || 'Unexpected response from TorBox (' + response.status + ').')
    }
    // Some create responses only identify cache hits in the success message.
    if (path === 'torrents/createtorrent' && /\b(?:found|using) cached torrent\b/i.test(result.detail)) {
      return { ...result.data, cached: true }
    }
    return result.data
  }

  async add(magnet, details = false) {
    const form = new FormData()
    form.set('magnet', magnet)
    if (details) form.set('details', 'true')
    return this.request('torrents/createtorrent', {}, form)
  }

  async list(queued, offset) {
    checkId(offset)
    const path = queued ? 'queued/getqueued' : 'torrents/mylist'
    const query = queued ? { type: 'torrent' } : { files: false }
    const rows = await this.request(path, { ...query, offset, limit: 50, bypass_cache: true })
    if (!Array.isArray(rows)) throw new Error('TorBox returned an invalid list.')
    return rows.map(t => this.summary(t, queued))
  }

  summary(t, queued = false) {
    return {
      id: t.id, name: t.name_override || t.name || 'Torrent #' + t.id,
      size: t.size, state: queued ? 'Queued' : t.download_state,
      progress: t.progress, speed: t.download_speed, eta: t.eta,
      ready: Boolean(t.download_present && !t.airlocked && t.download_finished !== false),
      processing: t.download_finished && !t.download_present, airlocked: t.airlocked, queued
    }
  }

  async item(id) {
    checkId(id)
    return this.request('torrents/myitem', { id, files: true, bypass_cache: true })
  }

  async files(id) {
    const item = await this.item(id)
    if (!item) throw new Error('Torrent unavailable. Refresh Downloads and try again.')
    return this.fileList(item)
  }

  fileList(item) {
    return (item.files || []).map(f => ({
      id: f.id, name: f.name || f.short_name || 'File ' + f.id, size: f.size, infected: f.infected
    }))
  }

  async focus({ id, queuedId, hash }) {
    if (id == null) {
      checkId(queuedId)
      const queue = await this.request('queued/getqueued', { type: 'torrent', bypass_cache: true })
      const entry = queue.find(t => t.id === queuedId)
      if (entry) return this.summary(entry, true)
      if (!hash) return null
      const rows = await this.request('torrents/mylist', { files: false, bypass_cache: true })
      id = rows.find(t => t.hash?.toLowerCase() === hash.toLowerCase())?.id
      if (id == null) return null
    }
    const item = await this.item(id)
    if (!item) return null
    const row = this.summary(item)
    if (row.ready) row.files = this.fileList(item)
    return row
  }

  async selectedLinks(id, fileIds) {
    checkId(id)
    if (!Array.isArray(fileIds) || !fileIds.length) throw new Error('Select at least one file.')
    fileIds.forEach(checkId)
    if (fileIds.length === 1) return [(await this.resolveDownload(id, fileIds[0])).url]
    const links = []
    for (let i = 0; i < fileIds.length; i += 100) {
      const batch = fileIds.slice(i, i + 100)
      const results = await this.request('torrents/requestdl/batch',
        { torrent_id: id, append_name: true }, { file_ids: batch })
      const byId = new Map(results.map(result => [result.file_id, result]))
      for (const fileId of batch) {
        const result = byId.get(fileId)
        if (!result?.success) throw new Error('TorBox could not prepare every selected link. Nothing was copied.')
        links.push(downloadUrl(result, this.key))
      }
    }
    return links
  }

  async control({ id, queued, operation }) {
    checkId(id)
    const operations = queued ? ['start', 'delete'] : ['resume', 'delete', 'reannounce', 'stop_seeding']
    if (!operations.includes(operation)) throw new Error('Unknown operation.')
    const path = queued ? 'queued/controlqueued' : 'torrents/controltorrent'
    await this.request(path, {}, { [queued ? 'queued_id' : 'torrent_id']: id, operation })
  }

  async resolveDownload(id, fileId) {
    checkId(id)
    const params = { torrent_id: id, append_name: true }
    // Resolve the actual file ID in the worker so closing the popup won't interrupt the request.
    if (fileId === undefined) {
      const files = await this.files(id)
      if (!files.length) throw new Error('TorBox has no files ready yet. Refresh and try again.')
      if (files.length > 1) return { files }
      if (files[0].infected) throw new Error('TorBox flagged this file as infected.')
      checkId(files[0].id)
      fileId = files[0].id
    }
    if (fileId === null) {
      if ((await this.files(id)).some(file => file.infected)) {
        throw new Error('TorBox flagged a file in this torrent as infected.')
      }
      params.zip_link = true
    } else {
      checkId(fileId)
      params.file_id = fileId
    }
    return { url: downloadUrl(await this.request('torrents/requestdl', params), this.key) }
  }

}
