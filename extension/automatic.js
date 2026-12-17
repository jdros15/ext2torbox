import { TorBox } from './torbox.js'
import { deliver } from './delivery.js'

const local = chrome.storage.local
const prefix = 'auto:'
const checking = new Set()
const maxWait = 7 * 24 * 60 * 60 * 1000

async function jobs() {
  return Object.entries(await local.get(null)).filter(([name]) => name.startsWith(prefix))
}

async function remove(name) {
  await local.remove(name)
  await chrome.alarms.clear(name)
}

export async function markScheduled(rows, downloadAfterCache) {
  const pending = await jobs()
  for (const row of rows) {
    const match = pending.find(([, job]) => (row.queued ? job.queuedId : job.id) === row.id)
    row.scheduled = Boolean(match)
    row.notifyOnly = Boolean(match && !match[1].cachedAtAdd && !downloadAfterCache)
    // The focused popup can see completion before the next background alarm.
    if (match && row.ready && row.files?.length) {
      void check(match[0], { id: row.id, name: row.name, download_present: true, files: row.files })
    }
  }
  return rows
}

export async function cancelJobs(id, queued = false) {
  for (const [name, job] of await jobs()) {
    if (id === undefined || (queued ? job.queuedId : job.id) === id) await remove(name)
  }
}

export async function restoreJobs() {
  for (const [name] of await jobs()) {
    if (!await chrome.alarms.get(name)) await schedule(name)
  }
}

function schedule(name) {
  return chrome.alarms.create(name, { periodInMinutes: 1 })
}

export async function track(data, key, cachedAtAdd) {
  const id = data?.torrent_id ?? data?.details?.id
  const hash = data?.hash?.toLowerCase()
  if (!Number.isSafeInteger(id) && !hash) return 'Added. Open Downloads to select the file.'
  const name = prefix + (hash || id)
  const current = await local.get(['apiKey', 'autoDownload', 'downloadAfterCache', name])
  if (!current.autoDownload || key !== current.apiKey) return 'Added to TorBox.'
  if (!current[name] || current[name].cachedAtAdd !== cachedAtAdd || current[name].id !== id) {
    await local.set({ [name]: { id, hash, queuedId: data.queued_id, cachedAtAdd, started: Date.now() } })
    await schedule(name)
  }
  // Try cached items immediately. Alarms keep working if the worker goes idle.
  void check(name, data.details)
  setTimeout(() => check(name), 6000)
  if (!cachedAtAdd && !current.downloadAfterCache) return 'Added to TorBox. You’ll be notified when caching finishes.'
  return 'Added to TorBox. Checking for a ready file.'
}

async function notifyReady(item, job) {
  const id = item.id ?? job.id
  const title = 'Ready on TorBox'
  const message = item.name || item.files[0].name || 'Torrent #' + id
  try {
    await chrome.notifications.create('ready:' + id, {
      type: 'basic', title, message: message.slice(0, 180),
      iconUrl: chrome.runtime.getURL('icons/128.png'),
      contextMessage: 'Click to open in EXT to TorBox'
    })
  } catch {
    await local.set({ autoNote: title + ' · ' + message })
  }
}

async function getItem(api, job, name) {
  if (Number.isSafeInteger(job.id)) return api.item(job.id)
  // A queued entry gets a new torrent ID when TorBox starts it.
  const rows = await api.request('torrents/mylist', { files: false, bypass_cache: true })
  const match = rows.find(row => row.hash?.toLowerCase() === job.hash)
  if (!match) return
  if ((await local.get(name))[name]?.started !== job.started) return
  await local.set({ [name]: { ...job, id: match.id } })
  return api.item(match.id)
}

async function check(name, details) {
  if (checking.has(name)) return
  checking.add(name)
  try {
    const { [name]: job, apiKey, autoDownload, multiFile } =
      await local.get([name, 'apiKey', 'autoDownload', 'multiFile'])
    if (!job || !autoDownload || !apiKey) return await remove(name)
    if (Date.now() - job.started > maxWait) {
      await remove(name)
      return await local.set({ autoNote: 'Monitoring stopped after 7 days. Check Downloads.' })
    }
    const api = new TorBox(apiKey)
    const item = details || await getItem(api, job, name)
    if (item?.airlocked || item?.files?.some(file => file.infected)) {
      await remove(name)
      return await local.set({ autoNote: 'Automatic download skipped a restricted or flagged torrent.' })
    }
    if (!item?.download_present || item.download_finished === false || !item.files?.length) return
    // A notification-only job must never request a file URL or contact a download manager.
    const preferences = await local.get([name, 'downloadAfterCache', 'autoDownload', 'apiKey'])
    if (preferences[name]?.started !== job.started || !preferences.autoDownload || preferences.apiKey !== apiKey) return
    if (!job.cachedAtAdd && (!preferences.downloadAfterCache || (item.files.length > 1 && multiFile !== 'largest'))) {
      await remove(name)
      return await notifyReady(item, job)
    }
    let file = item.files[0]
    if (item.files.length > 1) {
      if (multiFile !== 'largest') {
        await remove(name)
        return await local.set({ autoNote: 'Multiple files ready. Choose a file in Downloads.' })
      }
      file = item.files.reduce((a, b) => b.size > a.size ? b : a)
    }
    if (!Number.isSafeInteger(file.id)) return
    const { url } = await api.resolveDownload(item.id ?? job.id, file.id)
    // Settings or a manual download may have cancelled this while the API was busy.
    const latest = await local.get([name, 'autoDownload', 'apiKey', 'useManager', 'downloadAfterCache'])
    if (latest[name]?.started !== job.started || !latest.autoDownload || latest.apiKey !== apiKey) return
    await remove(name)
    if (!job.cachedAtAdd && !latest.downloadAfterCache) return await notifyReady(item, job)
    try {
      await deliver(url, latest.useManager)
    } catch {
      await local.set({ autoNote: 'Automatic download could not start. Retry from Downloads.' })
    }
  } catch {
    // A temporary network error or an item not yet in the library can be retried by the alarm.
  } finally {
    checking.delete(name)
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith(prefix)) void check(alarm.name)
})
