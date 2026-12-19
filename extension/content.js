(() => {
  if (globalThis.extToTorBox) return globalThis.extToTorBox()
  let directEnabled = false
  globalThis.extToTorBox = async () => {
    schedule()
    const result = await chrome.runtime.sendMessage({ type: 'pageOptions' }).catch(() => null)
    if (result?.ok && globalThis.extToTorBox && directEnabled !== result.data.autoDownload) {
      directEnabled = result.data.autoDownload
      schedule()
    }
  }

  const nativeSelector = [
    '.search-magnet-btn[data-id]', '.dwn-btn[data-id]', '.download-btn-magnet',
    'a[href^="magnet:?" i]', '[data-magnet^="magnet:?" i]'
  ].join(',')
  const titleSelector = 'a.torrent-title-link[href]'
  const selector = [nativeSelector, titleSelector, '.download-btn-file'].join(',')
  const buttons = new Map()
  const refreshMessage = 'EXT could not provide the magnet. Refresh the page and try again.'

  function direct(node) {
    return [node.getAttribute('href'), node.dataset.magnet].find(x => /^magnet:\?/i.test(x))
  }

  function rowLinkFor(node) {
    if (node.matches(titleSelector)) return node
    return node.closest('tr')?.querySelector('a.torrent-title-link[href],td:first-child a[href^="/"]')
  }

  function eligible(node) {
    if (node.parentElement?.closest(selector)) return false
    if (node.matches(nativeSelector)) {
      return !node.matches('.dwn-btn:not(.search-magnet-btn)') || !node.parentElement.querySelector('.search-magnet-btn')
    }
    if (node.matches(titleSelector)) {
      const row = node.closest('tr')
      return row && !row.querySelector(nativeSelector) && node.origin === location.origin &&
        /[-/]\d+\/?$/.test(node.pathname)
    }
    return !document.querySelector('.download-btn-magnet') && !node.parentElement.querySelector(nativeSelector)
  }

  function tokens(doc, search) {
    const code = Array.from(doc.querySelectorAll('script:not([src])'), s => s.textContent).join('\n')
    const page = search ? /\bsearchPageToken\s*=\s*['"]([^'"]+)/ : /\bpageToken\s*=\s*['"]([^'"]+)/
    const meta = doc.querySelector('meta[name="csrf-token"]')?.content
    const csrf = code.match(/\bcsrfToken\s*=\s*['"]([^'"]+)/)?.[1]
    return { token: code.match(page)?.[1], sessid: search ? meta || csrf : csrf || meta }
  }

  async function getMagnet(node) {
    const inline = direct(node)
    if (inline) return inline
    let search = node.matches('.search-magnet-btn,.dwn-btn,.torrent-title-link') &&
      !node.matches('.download-btn-magnet,.download-btn-file')
    const rowLink = rowLinkFor(node)
    const path = search ? rowLink?.pathname : location.pathname
    const id = node.dataset.id || node.dataset.torrentId || path?.match(/[-/](\d+)\/?$/)?.[1]
    if (!/^\d+$/.test(id)) throw new Error(refreshMessage)
    let { token, sessid } = tokens(document, search)

    // Older listings only provide the magnet on the torrent's detail page.
    if (search && (!token || !sessid) && rowLink?.origin === location.origin &&
        new RegExp('[-/]' + id + '/?$').test(path)) {
      const page = await fetch(rowLink.href, { mode: 'same-origin', signal: AbortSignal.timeout(12000) })
      const doc = new DOMParser().parseFromString(await page.text(), 'text/html')
      const link = doc.querySelector('.download-btn-magnet') || doc.querySelector('a[href^="magnet:?" i]:not(tr a)')
      if (link && direct(link)) return direct(link)
      search = false
      ;({ token, sessid } = tokens(doc, false))
    }
    if (!token || !sessid) throw new Error(refreshMessage)

    // Use the same per-page request as EXT without activating its magnet handler.
    const timestamp = Math.floor(Date.now() / 1000)
    const bytes = new TextEncoder().encode([id, timestamp, token].join('|'))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hmac = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
    const fields = search ? { hash: '', name: '' } : { action: 'get_magnet', download_type: 'magnet' }
    const endpoint = search ? 'getSearchMagnet.php' : 'getTorrentMagnet.php'
    const response = await fetch(location.origin + '/ajax/' + endpoint, {
      method: 'POST', mode: 'same-origin', signal: AbortSignal.timeout(18000),
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: new URLSearchParams({ torrent_id: id, timestamp, sessid, hmac, ...fields })
    })
    const result = await response.json().catch(() => null)
    const magnet = result?.url || result?.magnet || result?.data
    if (!response.ok || result?.success === false || !/^magnet:\?/i.test(magnet)) {
      throw new Error(refreshMessage)
    }
    return magnet
  }

  const icon = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 16a4.5 4.5 0 0 1 0-9 7 7 0 0 1 13.4 1A4.1 4.1 0 0 1 19 16M12 10v11m-4-4 4 4 4-4"/></svg>'
  let notice, timer
  function notify(message, error) {
    notice?.remove()
    clearTimeout(timer)
    notice = document.createElement('span')
    const root = notice.attachShadow({ mode: 'closed' })
    root.innerHTML = '<style>:host{all:initial!important}div{position:fixed;right:20px;bottom:20px;z-index:2147483647;max-width:min(330px,80vw);padding:13px 18px;border-radius:12px;background:#101b29;color:white;font:600 14px/1.5 system-ui;box-shadow:0 6px 26px #0005;border-left:4px solid #51e1b3}</style><div role="status"></div>'
    const box = root.querySelector('div')
    if (error) box.style.borderColor = '#ff8b88'
    box.textContent = message
    document.body.append(notice)
    timer = setTimeout(() => notice.remove(), error ? 6500 : 3200)
  }

  // EXT resolves the magnet and downloads the torrent with separate controls.
  // Keep the magnet as the source, but place our button beside the file action.
  function placement(node) {
    if (!node.matches('.download-btn-magnet,.download-btn-file') && node.closest('tr,.btn-blocks')) return node
    const control = node.closest('a,button') || node
    if (node.matches('.download-btn-file')) return control
    let group = control.parentElement
    const depthLimit = node.matches('.download-btn-magnet') ? 4 : 1
    for (let depth = 0; group && depth < depthLimit; depth++, group = group.parentElement) {
      const file = group.querySelector('.download-btn-file') ||
        [...group.querySelectorAll('a,button')].find(el =>
          /download\s+torrent$/i.test(el.textContent.trim()) || /^download\s+torrent$/i.test(el.title))
      if (file) return file.closest('a,button') || file
      if (group.matches('body,tr')) break
    }
    return control
  }

  const themeProperties = ['backgroundColor', 'backgroundImage', 'boxShadow', 'borderRadius',
    'borderTop', 'borderRight', 'borderBottom', 'borderLeft']
  const textProperties = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch',
    'fontVariant', 'fontFeatureSettings', 'fontVariationSettings', 'letterSpacing', 'wordSpacing',
    'textTransform', 'textShadow', 'lineHeight', 'color', 'textRendering', 'webkitFontSmoothing']

  function labelStyle(anchor) {
    const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const text = walker.currentNode
      if (/torrent/i.test(text.data) && text.parentElement.getClientRects().length) {
        return getComputedStyle(text.parentElement)
      }
    }
    return getComputedStyle(anchor)
  }

  function readTheme(anchor, compact) {
    const style = getComputedStyle(anchor)
    const rect = anchor.getBoundingClientRect()
    const height = rect.height
    if (!height || anchor.matches(titleSelector)) return
    const theme = { height: height + 'px' }
    for (const prop of themeProperties) theme[prop] = style[prop]
    const text = compact ? style : labelStyle(anchor)
    for (const prop of textProperties) theme[prop] = text[prop]
    if (compact) {
      theme.width = Math.max(height, 24) + 'px'
    } else {
      theme.paddingInline = parseFloat(style.paddingLeft) < 3 ? '12px' : style.paddingInline
      if (text.textTransform === 'none' && /DOWNLOAD\s+TORRENT/.test(anchor.textContent)) {
        theme.textTransform = 'uppercase'
      }
    }
    // Measure the rendered space, including whitespace between inline controls.
    const parent = getComputedStyle(anchor.parentElement)
    const gap = /flex|grid/.test(parent.display) ? parseFloat(parent.columnGap) || 0 : 0
    const occupied = gap + (parseFloat(style.marginRight) || 0)
    const previous = anchor.previousElementSibling?.getBoundingClientRect()
    const distance = previous && rect.left - previous.right
    const sameRow = previous && previous.bottom > rect.top && previous.top < rect.bottom
    const between = !compact && sameRow && distance >= 0 && distance <= 40
      ? distance : (occupied + (parseFloat(style.marginLeft) || 0) || 5)
    return { theme, spacing: (between - occupied) + 'px', between: between + 'px' }
  }

  function insert(node, anchor) {
    const host = document.createElement('span')
    host.dataset.extTorbox = ''
    const root = host.attachShadow({ mode: 'closed' })
    const compact = Boolean(node.closest('tr,.btn-blocks')) && !node.matches('.download-btn-magnet,.download-btn-file')
    root.innerHTML = '<style>' +
      ':host{all:initial!important;display:inline-flex!important;vertical-align:middle!important;gap:var(--ext-tb-gap,5px)!important;margin-inline-start:var(--ext-tb-spacing,5px)!important;top:var(--ext-tb-offset,0px)!important;position:relative!important}' +
      'button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;background:#1673bc;color:white;border:none;border-radius:3px;padding:0 13px;height:36px;font:700 12px system-ui;cursor:pointer}' +
      'button.compact{height:28px;width:30px;padding:0}button:hover{filter:brightness(1.12)}button:disabled{cursor:wait;opacity:.8}button:focus-visible{outline:3px solid #3686ff}' +
      'svg{width:1.2em;height:1.2em}' +
      '</style><button type="button">' + icon + '<span></span></button>'
    const add = root.querySelector('button')
    add.classList.toggle('compact', compact)
    const direct = add.cloneNode(true)
    direct.querySelector('path').setAttribute('d', 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5')
    direct.style.display = directEnabled ? '' : 'none'
    root.append(direct)
    bindButton(node, host, add, compact, false)
    bindButton(node, host, direct, compact, true)
    anchor.after(host)
    buttons.set(node, { host, add, direct, compact })
  }

  function bindButton(node, host, button, compact, direct) {
    function label(text, symbol) {
      button.title = text
      button.setAttribute('aria-label', text)
      button.querySelector('svg').style.display = symbol ? 'none' : ''
      button.querySelector('span').textContent = compact ? symbol || '' : text
      button.querySelector('span').hidden = compact && !symbol
    }
    const reset = () => label(direct ? 'Download with TorBox' : 'Add to TorBox')
    reset()
    button.addEventListener('click', async event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.isTrusted || button.disabled || (direct && !directEnabled)) return
      button.disabled = true
      label('Adding…', '…')
      try {
        const magnet = await getMagnet(node)
        if (!host.isConnected || !globalThis.extToTorBox) return
        const result = await chrome.runtime.sendMessage({ type: 'add', magnet, direct })
        if (!result?.ok) throw new Error(result?.error || 'Reload this tab to reconnect the extension.')
        label('Added', '✓')
        notify(result.data)
      } catch (error) {
        label('Retry', '!')
        notify(error.name === 'Error' ? error.message : refreshMessage, true)
      } finally {
        setTimeout(() => { reset(); button.disabled = false }, 2200)
      }
    })
  }

  function scan() {
    for (const [node, { host }] of buttons) {
      if (!node.isConnected || !host.isConnected || !node.matches(selector) ||
          !eligible(node)) {
        host.remove()
        buttons.delete(node)
      }
    }
    const placed = new Map()
    for (const node of document.querySelectorAll(selector)) {
      if (!eligible(node)) continue
      const anchor = placement(node)
      if (placed.has(anchor)) {
        buttons.get(node)?.host.remove()
        buttons.delete(node)
        continue
      }
      if (!buttons.has(node)) insert(node, anchor)
      const { host, direct } = buttons.get(node)
      direct.style.display = directEnabled ? '' : 'none'
      if (anchor.nextElementSibling !== host) anchor.after(host)
      placed.set(anchor, buttons.get(node))
    }
    // Read every reference style before writing so long results lists only need one layout pass.
    const updates = []
    for (const [anchor, entry] of placed) {
      const styles = readTheme(anchor, entry.compact)
      if (styles) updates.push({ anchor, ...entry, ...styles })
    }
    for (const { add, direct, host, theme, spacing, between } of updates) {
      Object.assign(add.style, theme)
      Object.assign(direct.style, theme)
      if (host.style.getPropertyValue('--ext-tb-spacing') !== spacing) {
        host.style.setProperty('--ext-tb-spacing', spacing)
      }
      if (host.style.getPropertyValue('--ext-tb-gap') !== between) host.style.setProperty('--ext-tb-gap', between)
    }
    // Inline controls may use a different baseline, even when their heights match.
    const offsets = updates.filter(({ compact }) => compact).map(({ anchor, host }) => {
      const rect = anchor.getBoundingClientRect()
      const current = host.getBoundingClientRect()
      const previous = parseFloat(host.style.getPropertyValue('--ext-tb-offset')) || 0
      const top = current.top - previous
      const offset = current.left >= rect.right && top < rect.bottom && top + current.height > rect.top
        ? rect.top - top : 0
      return { host, offset: offset + 'px' }
    })
    for (const { host, offset } of offsets) {
      if (host.style.getPropertyValue('--ext-tb-offset') !== offset) host.style.setProperty('--ext-tb-offset', offset)
    }
  }

  let frame
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = null; scan() })
  }
  const observer = new MutationObserver(changes => {
    if (changes.some(change => !change.target.hasAttribute?.('data-ext-torbox'))) schedule()
  })
  observer.observe(document, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'data-id', 'data-magnet', 'class', 'style', 'data-theme', 'data-bs-theme', 'data-mode']
  })
  const events = new AbortController()
  const options = { signal: events.signal }
  window.addEventListener('pageshow', event => {
    if (event.persisted) void globalThis.extToTorBox()
    else schedule()
  }, options)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) schedule()
  }, options)
  window.addEventListener('resize', schedule, options)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedule, options)
  document.addEventListener('load', event => {
    if (event.target.matches?.('link[rel="stylesheet"]')) schedule()
  }, { ...options, capture: true })
  document.addEventListener('transitionend', event => {
    if (event.target.matches(selector + ',html,body')) schedule()
  }, options)
  document.fonts.addEventListener('loadingdone', schedule, options)
  // A previous extension instance can leave inert controls in an open document.
  for (const host of document.querySelectorAll('span[data-ext-torbox]')) host.remove()
  void globalThis.extToTorBox()
  chrome.runtime.onMessage.addListener(function detach(message, sender, respond) {
    if (message.type === 'checkButtons') {
      schedule()
      respond(true)
      return
    }
    if (message.type !== 'detach') return
    observer.disconnect()
    events.abort()
    cancelAnimationFrame(frame)
    for (const { host } of buttons.values()) host.remove()
    buttons.clear()
    notice?.remove()
    globalThis.extToTorBox = false
    chrome.runtime.onMessage.removeListener(detach)
  })
})()
