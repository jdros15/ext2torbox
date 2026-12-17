import { DEFAULT_SITE, siteOrigin } from './common.js'

const $ = id => document.getElementById(id)
let config, queued = false, offset = 0, version = 0, noticeTimer
let actionPending = false, focusTarget

async function send(type, params = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...params })
  if (!result?.ok) throw new Error(result?.error || 'Reopen the extension and try again.')
  return result.data
}

function notice(message, error = false) {
  clearTimeout(noticeTimer)
  delete $('notice').dataset.retry
  $('notice').hidden = !message
  $('notice').classList.toggle('error', error)
  $('notice').textContent = message || ''
  if (message && !error) noticeTimer = setTimeout(() => notice(), 3300)
}

function show(view) {
  version++
  focusTarget = null
  notice()
  for (const item of document.querySelectorAll('main')) item.hidden = item.id !== view
  $('status').hidden = !config.connected
  $('settings').hidden = view === 'setup'
  window.scrollTo(0, 0)
}

function reveal(visible) {
  $('apiKey').type = visible ? 'text' : 'password'
  $('reveal').title = visible ? 'Hide key' : 'Show key'
  $('reveal').setAttribute('aria-label', $('reveal').title)
  $('reveal').setAttribute('aria-pressed', visible)
}

function setup() {
  show('setup')
  reveal(false)
  const { connected, site } = config
  $('site').value = site
  $('openAfterAdd').checked = config.openAfterAdd
  $('autoDownload').checked = config.autoDownload
  $('downloadAfterCache').checked = config.downloadAfterCache
  $('useManager').checked = config.useManager
  $('multiFile').value = config.multiFile
  $('multiRow').hidden = $('cacheRow').hidden = !config.autoDownload
  $('apiKey').value = ''
  $('apiKey').required = !connected
  $('apiKey').placeholder = connected ? '••••••••••••••••' : 'Paste your API key'
  $('keyHint').textContent = connected ? 'Leave blank to keep your current key.' : 'Find your API key in your TorBox account settings.'
  $('edit').hidden = !connected
  $('title').textContent = connected ? 'Settings' : 'Connect to TorBox'
  $('save').querySelector('span').textContent = connected ? 'Save changes' : 'Connect to TorBox'
}

$('settings').onclick = setup
$('autoDownload').onchange = () => {
  $('multiRow').hidden = $('cacheRow').hidden = !$('autoDownload').checked
}
$('cancel').onclick = () => { $('apiKey').value = ''; manager() }
$('reset').onclick = () => { $('site').value = DEFAULT_SITE }
$('reveal').onclick = () => reveal($('apiKey').type === 'password')
$('disconnect').onclick = async () => {
  try {
    await send('disconnect')
    config.connected = false
    $('list').replaceChildren()
    $('fileList').replaceChildren()
    setup()
  } catch (error) { notice(error.message, true) }
}

$('config').onsubmit = async event => {
  event.preventDefault()
  notice()
  const button = $('save')
  const label = button.querySelector('span')
  const original = label.textContent
  try {
    const site = siteOrigin($('site').value)
    const key = $('apiKey').value.trim()
    button.disabled = $('cancel').disabled = $('disconnect').disabled = true
    label.textContent = 'Connecting…'
    if (site !== DEFAULT_SITE && !await chrome.permissions.request({ origins: [site + '/*'] })) {
      throw new Error('Site access declined. Your previous settings are unchanged.')
    }
    const preferences = {
      site, openAfterAdd: $('openAfterAdd').checked,
      autoDownload: $('autoDownload').checked, useManager: $('useManager').checked,
      downloadAfterCache: $('autoDownload').checked && $('downloadAfterCache').checked,
      multiFile: $('multiFile').value
    }
    await send('configure', { key, ...preferences })
    config = { connected: true, ...preferences }
    $('apiKey').value = ''
    offset = 0
    manager(false)
  } catch (error) {
    notice(error.message, true)
  } finally {
    label.textContent = original
    button.disabled = $('cancel').disabled = $('disconnect').disabled = false
  }
}

function element(tag, style, text) {
  const node = document.createElement(tag)
  if (style) node.className = style
  if (text) node.textContent = text
  return node
}

function button(label, action, icon, style = 'small') {
  const node = element('button', style, style.includes('icon') ? '' : label)
  node.title = label
  node.setAttribute('aria-label', label)
  if (icon) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const use = document.createElementNS(svg.namespaceURI, 'use')
    use.setAttribute('href', '#' + icon)
    svg.append(use)
    node.prepend(svg)
  }
  node.onclick = action
  return node
}

function size(bytes) {
  if (!(bytes > 0)) return '0 B'
  const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit]
}

function eta(seconds) {
  if (seconds < 60) return '<1 min'
  if (seconds < 3600) return Math.ceil(seconds / 60) + ' min'
  return Math.floor(seconds / 3600) + ' h ' + Math.floor(seconds % 3600 / 60) + ' min'
}

async function runAction(trigger, task, success, reload = false) {
  if (actionPending) return
  actionPending = trigger.disabled = true
  notice()
  const owner = ++version
  $('refresh').disabled = false
  try {
    const result = await task()
    if (owner !== version) return
    if (typeof success === 'function') return await success(result)
    if (reload) refresh()
    notice(success)
  } catch (error) {
    if (owner === version) notice(error.message, true)
  } finally {
    actionPending = trigger.disabled = false
  }
}

function control(item, operation, trigger) {
  const { id, queued } = item
  const messages = {
    start: 'Start requested.', reannounce: 'Requested more peers.', resume: 'Resume requested.',
    stop_seeding: 'Requested a stop to seeding.', delete: 'Removed from TorBox.'
  }
  return runAction(trigger, () => send('control', { id, queued, operation }), () => {
    if (operation === 'delete' && focusTarget) manager(queued)
    else refresh()
    notice(messages[operation])
  })
}

function confirmDelete(item, trigger) {
  const dialog = document.querySelector('dialog')
  $('targetName').textContent = item.name
  dialog.returnValue = ''
  dialog.onclose = () => {
    if (dialog.returnValue === 'delete') control(item, 'delete', trigger)
  }
  dialog.showModal()
}

function torrent(item) {
  const card = element('article')
  const row = element('div', 'row')
  const name = element('div', 'name', item.name)
  name.title = item.name
  row.append(name, button('Delete', e => confirmDelete(item, e.currentTarget), 'trash', 'icon danger'))
  const meta = element('div', 'meta')
  const state = item.state || 'Pending'
  let label = state[0].toUpperCase() + state.slice(1)
  if (item.ready) label = 'Ready'
  else if (item.airlocked) label = 'Airlocked'
  else if (item.processing) label = 'Processing'
  meta.append(element('span', item.ready ? 'state ready' : 'state', label))
  const monitoring = focusTarget && !item.ready && !item.queued && !item.airlocked && !item.processing
  if (item.size && !monitoring) meta.append(element('span', '', size(item.size)))
  card.append(row, meta)

  const actions = element('div', 'actions')
  if (item.scheduled && !item.ready) {
    actions.append(button(item.notifyOnly ? 'Cancel notification' : 'Cancel auto-download', e => runAction(e.currentTarget,
      () => send('cancelAuto', { id: item.id, queued: item.queued }),
      item.notifyOnly ? 'Notification cancelled. Your torrent stays in TorBox.' :
        'Auto-download cancelled. Your torrent stays in TorBox.', true)))
  }
  const action = (text, op) => button(text, e => control(item, op, e.currentTarget))
  if (item.queued) {
    actions.append(action('Start now', 'start'))
  } else if (item.airlocked || item.processing) {
    if (item.scheduled) card.append(actions)
    return card
  } else if (item.ready) {
    actions.append(button('Download', e => download(e.currentTarget, item), 'download', 'small highlight'),
      copyButton(item),
      button('Files', () => files(item), 'folder'))
    if (/^(uploading|seeding|stalledUP|forcedUP)$/i.test(state)) actions.append(action('Stop seeding', 'stop_seeding'))
  } else {
    const progress = element('progress')
    progress.value = Math.min(1, Math.max(0, Number(item.progress) || 0))
    progress.setAttribute('aria-label', item.name)
    const percent = Math.floor(progress.value * 100) + '%'
    meta.append(element('span', monitoring ? 'percent' : '', percent))
    card.append(progress)
    const stats = monitoring ? element('div', 'meta stats') : meta
    if (monitoring) {
      card.classList.add('monitor')
      if (item.size) stats.append(element('span', '', size(item.size * progress.value) + ' / ' + size(item.size)))
      card.append(stats)
    }
    if (item.speed > 0) stats.append(element('span', '', size(item.speed) + '/s'))
    if (item.eta > 0 && item.eta < 8640000) stats.append(element('span', '', eta(item.eta) + ' left'))
    if (monitoring) {
      const note = item.notifyOnly ? 'You’ll be notified when ready' : 'Checking TorBox every 5 seconds'
      card.append(element('p', 'watching', note))
    }
    if (/paused|stopped/i.test(state)) actions.append(action('Resume', 'resume'))
    actions.append(action('Reannounce', 'reannounce'))
  }
  card.append(actions)
  return card
}

function manager(queue = queued, target = null) {
  if (queue !== queued) offset = 0
  queued = queue
  show('manager')
  focusTarget = target
  $('showAll').hidden = !target
  $('queue').setAttribute('aria-pressed', queued)
  $('torrents').setAttribute('aria-pressed', !queued)
  refresh(true)
}

async function refresh(reset = false) {
  const owner = ++version
  nextRefresh = Date.now() + (focusTarget ? 5000 : 20000)
  const list = $('list')
  $('refresh').disabled = true
  if (reset) {
    $('paging').hidden = true
    list.replaceChildren(element('div', 'empty', 'Loading…'))
  }
  try {
    if (focusTarget) {
      const item = await send('focus', { target: focusTarget })
      if (owner !== version) return
      if ($('notice').dataset.retry) notice()
      if (!item) {
        list.replaceChildren(element('div', 'empty', 'Waiting for TorBox to list this torrent…'))
        return
      }
      if (!item.queued && queued) return manager(false, { id: item.id })
      if (item.ready && item.files?.length > 1) return files(item, item.files)
      if (item.ready && !item.scheduled) nextRefresh = Date.now() + 20000
      list.replaceChildren(torrent(item))
      return
    }
    const rows = await send('list', { queued, offset })
    if (owner !== version) return
    if (rows.length) {
      const scroll = list.scrollTop
      list.replaceChildren(...rows.map(torrent))
      list.scrollTop = scroll
    } else if (offset > 0) {
      offset -= 50
      return refresh(true)
    } else {
      const empty = element('div', 'empty')
      const art = element('img')
      art.src = 'box.svg'
      art.alt = ''
      empty.append(art, element('h2', '', queued ? 'Queue is empty' : 'No downloads yet'),
        element('p', '', queued ? 'Torrents waiting for a slot will appear here.' :
          'Click Add to TorBox on ' + new URL(config.site).hostname + ' to get started.'))
      list.replaceChildren(empty)
    }
    $('paging').hidden = !offset && rows.length < 50
    $('page').textContent = 'Page ' + (offset / 50 + 1)
    $('prev').disabled = !offset
    $('next').disabled = rows.length < 50
  } catch (error) {
    if (owner !== version) return
    if (reset) list.replaceChildren(element('div', 'empty', 'Use Refresh to try again.'))
    notice(error.message, true)
    if (focusTarget) {
      $('notice').dataset.retry = 'true'
      nextRefresh = Date.now() + 20000
    }
  } finally {
    if (owner === version) $('refresh').disabled = false
  }
}

function download(trigger, item, fileId) {
  return runAction(trigger, () => send('download', { id: item.id, fileId }), result => {
    if (result?.files) return files(item, result.files)
    notice(result?.manager ? 'Download requested. Check your manager or Chrome.' : 'Download sent to Chrome.')
  })
}

async function writeLinks(urls) {
  try {
    await navigator.clipboard.writeText(urls.join('\n'))
  } catch {
    throw new Error('Chrome could not copy the links. Keep this popup open and try again.')
  }
  const count = urls.length
  notice((count === 1 ? 'Link copied.' : count + ' links copied.') + ' Keep links private. They may contain your API key.')
}

function copyButton(item, fileId) {
  return button('Copy link', event => {
    runAction(event.currentTarget, () => send('copyLink', { id: item.id, fileId }), async result => {
      if (result.files) {
        await files(item, result.files)
        notice('Choose Copy link beside the file you want.')
        return
      }
      await writeLinks([result.url])
    })
  }, 'copy')
}

function selectionControls(item) {
  const checks = [...$('fileList').querySelectorAll('input[type=checkbox]')]
  const all = $('selectAll')
  const copy = $('copySelected')
  const selected = () => checks.filter(box => box.checked)
  function update() {
    const count = selected().length
    all.checked = count === checks.length && count > 0
    all.indeterminate = count > 0 && count < checks.length
    $('selectionCount').textContent = count + ' of ' + checks.length
    copy.disabled = !count
  }
  $('fileList').onchange = update
  all.onchange = () => {
    for (const check of checks) check.checked = all.checked
    update()
  }
  copy.onclick = async () => {
    if (actionPending) return
    const fileIds = selected().map(box => Number(box.value))
    for (const check of checks) check.disabled = true
    all.disabled = true
    const label = copy.lastChild
    label.textContent = 'Preparing links…'
    try {
      await runAction(copy, () => send('copySelected', { id: item.id, fileIds }), writeLinks)
    } finally {
      for (const check of checks) check.disabled = false
      all.disabled = false
      label.textContent = 'Copy selected links'
      if ($('fileList').onchange === update) update()
    }
  }
  update()
  $('selection').hidden = !checks.length
}

async function files(item, knownFiles) {
  show('files')
  const owner = version
  $('torrentName').textContent = item.name
  $('torrentName').title = item.name
  $('selection').hidden = true
  $('zip').hidden = true
  $('zip').onclick = () => download($('zip'), item, null)
  const list = $('fileList')
  list.replaceChildren(element('div', 'empty', 'Loading files…'))
  try {
    const entries = knownFiles ?? await send('files', { id: item.id })
    if (owner !== version) return
    $('zip').hidden = entries.length < 2 || entries.some(f => f.infected)
    const multi = entries.length > 1
    const folder = entries[0]?.name?.match(/^[^/\\]+[/\\]/)?.[0]
    const prefix = multi && folder && entries.every(f => f.name?.startsWith(folder)) ? folder : ''
    list.replaceChildren(...entries.map((file, index) => {
      const row = element('div', 'file')
      const selectable = multi && !file.infected
      const description = element(selectable ? 'label' : 'div', '', file.name.slice(prefix.length))
      description.title = file.name
      if (selectable) {
        const check = element('input')
        check.type = 'checkbox'
        check.value = file.id
        check.id = 'file-' + index
        description.htmlFor = check.id
        row.append(check)
      }
      description.append(element('small', '', size(file.size)))
      const save = button('Download ' + file.name, e => download(e.currentTarget, item, file.id), 'download', 'icon ready')
      row.append(description)
      if (file.infected) row.append(element('span', 'danger', 'Infected'))
      else row.append(save, copyButton(item, file.id))
      return row
    }))
    if (multi) selectionControls(item)
    if (!entries.length) list.append(element('div', 'empty', 'No files available yet.'))
  } catch (error) {
    if (owner === version) list.replaceChildren(element('div', 'empty', error.message))
  }
}

$('back').onclick = () => manager(false)
$('showAll').onclick = () => manager(false)
$('torrents').onclick = () => manager(false)
$('queue').onclick = () => manager(true)
$('refresh').onclick = () => { notice(); refresh() }
$('prev').onclick = () => { offset -= 50; refresh(true) }
$('next').onclick = () => { offset += 50; refresh(true) }
let nextRefresh = 0
setInterval(() => {
  if (!$('manager').hidden && !$('refresh').disabled && ($('notice').hidden || $('notice').dataset.retry) &&
      !document.querySelector('dialog[open]') && !actionPending && !document.hidden && Date.now() >= nextRefresh) {
    refresh()
  }
}, 1000)

try {
  const { id: windowId } = await chrome.windows.getCurrent()
  config = await send('settings', { windowId })
  if (config.connected) {
    manager(config.target?.queuedId != null && config.target.id == null, config.target)
    if (!config.target && config.autoNote) notice(config.autoNote)
  }
  else setup()
} catch (error) { notice(error.message, true) }
