import { DEFAULT_SITE, siteOrigin, isMagnet } from './common.js'
import { TorBox } from './torbox.js'
import { track, cancelJobs, restoreJobs, markScheduled } from './automatic.js'
import { deliver } from './delivery.js'

const local = chrome.storage.local
const secured = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
const scriptId = 'ext-buttons'
const match = site => site + '/*'

async function settings() {
  await secured
  return local.get({ site: DEFAULT_SITE, apiKey: '', autoDownload: false, useManager: false,
    openAfterAdd: true, downloadAfterCache: false, multiFile: 'choose' })
}

async function register(site) {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [scriptId] })
  const script = { id: scriptId, matches: [match(site)], js: ['content.js'], runAt: 'document_start',
    persistAcrossSessions: true }
  if (existing.length) await chrome.scripting.updateContentScripts([script])
  else await chrome.scripting.registerContentScripts([script])
}

function inject(tabId) {
  return chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
}

// Registration covers future navigations. Also update pages the user already has open.
async function updatePages(site, previous) {
  const tabs = await chrome.tabs.query({ url: [...new Set([match(site), match(previous)])] })
  await Promise.allSettled(tabs.filter(tab => !tab.discarded).map(tab => {
    if (new URL(tab.url).origin !== site) return chrome.tabs.sendMessage(tab.id, { type: 'detach' })
    return inject(tab.id)
  }))
}

async function restorePages() {
  const { site } = await settings()
  await register(site)
  await updatePages(site, site)
}

chrome.runtime.onInstalled.addListener(restoreJobs)
chrome.runtime.onInstalled.addListener(restorePages)
chrome.runtime.onStartup.addListener(restoreJobs)
chrome.runtime.onStartup.addListener(restorePages)

// A restored tab can start loading before registration and miss the startup query.
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status !== 'complete' || !tab.url?.startsWith('https://') || tab.discarded) return
  const { site } = await local.get({ site: DEFAULT_SITE })
  if (new URL(tab.url).origin !== site) return
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'checkButtons' }, { frameId: 0 })
  } catch {
    // The tab may close or navigate away before injection.
    await inject(tabId).catch(() => {})
  }
})

async function configure(message, current) {
  const site = siteOrigin(message.site)
  const apiKey = message.key.trim() || current.apiKey
  if (!await chrome.permissions.contains({ origins: [match(site)] })) {
    throw new Error('Allow Chrome access to the selected EXT site first.')
  }
  if (message.key.trim() || !current.apiKey) await new TorBox(apiKey).request('user/me')
  await register(site)
  const autoDownload = Boolean(message.autoDownload)
  const downloadAfterCache = autoDownload && Boolean(message.downloadAfterCache)
  const useManager = Boolean(message.useManager)
  const openAfterAdd = message.openAfterAdd !== false
  const multiFile = message.multiFile === 'largest' ? 'largest' : 'choose'
  if (current.apiKey !== apiKey || !autoDownload) await cancelJobs()
  if (!openAfterAdd || current.apiKey !== apiKey) await chrome.storage.session.clear()
  await local.set({ site, apiKey, autoDownload, downloadAfterCache, useManager, multiFile, openAfterAdd })
  await updatePages(site, current.site)
  if (current.site !== site && current.site !== DEFAULT_SITE) {
    await chrome.permissions.remove({ origins: [match(current.site)] })
  }
}

// Pass the destination to the extension popup only, scoped to the originating window.
async function openAdded(tab, data, show = true) {
  const windowId = tab.windowId
  const name = 'target:' + windowId
  const target = { id: data?.torrent_id ?? data?.details?.id, queuedId: data?.queued_id,
    hash: data?.hash, created: Date.now() }
  if (target.id != null || target.queuedId != null) {
    await chrome.storage.session.set({ [name]: target })
  } else await chrome.storage.session.remove(name)
  if (!show) return
  // If Chrome cannot display it, the next manual open can still reach this torrent.
  const [active] = await chrome.tabs.query({ windowId, active: true })
  if (active?.id === tab.id) await chrome.action.openPopup({ windowId })
}

async function directDownload(tab, result, current) {
  const id = result?.torrent_id ?? result?.details?.id
  let item = result?.details
  // An add may return only an ID. Reuse the first status read for the download job.
  if (!item && Number.isSafeInteger(id)) {
    item = await new TorBox(current.apiKey).item(id).catch(() => null)
  }
  const state = (item?.download_state || '').toLowerCase()
  const cached = result?.cached === true || item?.cached === true || state === 'cached' || Boolean(item?.cached_at)
  const waiting = result?.queued_id != null || item?.download_present === false ||
    item?.download_finished === false || state === 'downloading'
  const uncached = !cached && (result?.cached === false || item?.cached === false || waiting)
  // Remember the original state. After caching, the same torrent may report cached: true.
  const cachedAtAdd = cached || (!uncached && item?.download_present === true)
  const status = await track({ ...result, details: item }, current.apiKey, cachedAtAdd)
  const chooseFiles = item?.download_present && item.files?.length > 1 && current.multiFile === 'choose'
  if (current.openAfterAdd && (uncached || chooseFiles)) {
    void openAdded(tab, result, uncached).catch(() => {})
  }
  if (chooseFiles && !uncached) return 'Multiple files ready. Open EXT to TorBox to choose files.'
  return status
}

chrome.notifications.onClicked.addListener(async notificationId => {
  const match = /^ready:(\d+)$/.exec(notificationId)
  if (!match) return
  await chrome.notifications.clear(notificationId)
  const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
  if (window?.id == null) return
  await chrome.storage.session.set({
    ['target:' + window.id]: { id: Number(match[1]), created: Date.now() }
  })
  try { await chrome.action.openPopup({ windowId: window.id }) } catch {
    // The target remains available when the user opens the popup manually.
  }
})

async function takeTarget(windowId) {
  const name = 'target:' + windowId
  const target = (await chrome.storage.session.get(name))[name]
  if (!target) return
  await chrome.storage.session.remove(name)
  if (Date.now() - target.created < 120000) return target
}

const pending = new Map()
async function handle(message, sender) {
  const current = await settings()
  if (message.type === 'add' || message.type === 'pageOptions') {
    if (!sender.tab || sender.frameId !== 0 || sender.origin !== current.site) throw new Error('Check the EXT domain.')
    if (message.type === 'pageOptions') return { autoDownload: current.autoDownload }
    if (!isMagnet(message.magnet)) throw new Error('Check the magnet link.')
    const direct = message.direct && current.autoDownload
    if (!direct && current.openAfterAdd && !current.apiKey) void openAdded(sender.tab).catch(() => {})
    const key = new URL(message.magnet).searchParams.get('xt').toLowerCase()
    if (!pending.has(key)) {
      const job = new TorBox(current.apiKey).add(message.magnet, direct || current.openAfterAdd)
      pending.set(key, job.finally(() => pending.delete(key)))
    }
    const result = await pending.get(key)
    if (direct) return directDownload(sender.tab, result, current)
    if (current.openAfterAdd) void openAdded(sender.tab, result).catch(() => {})
    return 'Added to TorBox. Manage it from the extension.'
  }

  if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('Open the extension to manage downloads.')
  switch (message.type) {
    case 'settings': {
      const { apiKey, ...preferences } = current
      const { autoNote } = await local.get('autoNote')
      if (autoNote) await local.remove('autoNote')
      const target = apiKey ? await takeTarget(message.windowId) : undefined
      return { ...preferences, connected: Boolean(apiKey), autoNote, target }
    }
    case 'configure': return configure(message, current)
    case 'disconnect':
      await chrome.storage.session.clear()
      await local.remove(['apiKey', 'autoNote'])
      return cancelJobs()
  }

  const api = new TorBox(current.apiKey)
  switch (message.type) {
    case 'focus': {
      const row = await api.focus(message.target)
      if (row && current.autoDownload) await markScheduled([row], current.downloadAfterCache)
      return row
    }
    case 'list': {
      const rows = await api.list(message.queued, message.offset)
      return current.autoDownload ? markScheduled(rows, current.downloadAfterCache) : rows
    }
    case 'cancelAuto':
      if (!Number.isSafeInteger(message.id)) throw new Error('Invalid torrent ID.')
      return cancelJobs(message.id, message.queued)
    case 'control':
      await api.control(message)
      if (message.operation === 'delete') await cancelJobs(message.id, message.queued)
      return
    case 'files': return api.files(message.id)
    case 'copyLink': return api.resolveDownload(message.id, message.fileId)
    case 'copySelected': return api.selectedLinks(message.id, message.fileIds)
    case 'download': {
      const result = await api.resolveDownload(message.id, message.fileId)
      if (result.files) return result
      await cancelJobs(message.id)
      return deliver(result.url, current.useManager)
    }
    default: throw new Error('Unknown extension command.')
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target === 'delivery') return
  handle(message, sender).then(
    data => respond({ ok: true, data }),
    error => respond({ ok: false, error: error.message })
  )
  return true
})
