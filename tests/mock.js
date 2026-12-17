() => {
  self.adds = []
  self.controls = []
  self.downloads = []
  self.linkRequests = []
  self.notifications = []
  chrome.notifications.create = async (id, options) => {
    notifications.push({ id, ...options })
    return id
  }
  const save = chrome.downloads.download.bind(chrome.downloads)
  chrome.downloads.download = async ({ url, saveAs }) => {
    downloads.push(url)
    // Exercise the native download manager with a harmless local payload.
    return save({ url: 'data:text/plain,extension-test', filename: 'fixture.txt', saveAs })
  }
  self.fetch = async (url, { headers, body }) => {
    if (url.origin !== 'https://api.torbox.app') throw Error('Unexpected request')
    const path = url.pathname.split('/').pop()
    if (path !== 'requestdl' && path !== 'batch' && headers.Authorization !== 'Bearer test-key') {
      return Response.json({ success: false }, { status: 401 })
    }
    let data = {}
    switch (path) {
      case 'me': break
      case 'createtorrent':
        adds.push(body.get('magnet'))
        if (self.queueAdd) data = { queued_id: 7, hash: 'b'.repeat(40) }
        else if (body.has('details')) data = { torrent_id: self.addId || 6, hash: 'a'.repeat(40) }
        if (self.details) data.details = self.details
        break
      case 'mylist':
        data = [
          { id: 3, name: 'Ubuntu 24.04.2 LTS Desktop amd64.iso', size: 6345000000,
            download_state: 'downloading', progress: 0.46, download_speed: 3450000, eta: 895 },
          { id: 4, name: 'Blender Open Movies Collection', size: 7389000000,
            download_present: true, download_state: 'uploading' },
          { id: 5, name: 'Debian 13.0.0 netinst.iso', size: 789000000,
            download_state: 'paused', progress: 0.12 },
          { id: 6, name: 'Example.mkv', size: 101000000,
            download_present: !self.waiting, download_state: self.waiting ? 'downloading' : 'completed' }
        ]
        break
      case 'getqueued': data = [{ id: 7, name: 'Linux Mint' }]; break
      case 'controlqueued':
      case 'controltorrent': controls.push(JSON.parse(body)); break
      case 'myitem':
        if (self.collection) {
          data = self.collection
          break
        }
        if (url.searchParams.get('id') === '6') {
          data = { id: 6, name: 'Example.mkv', download_present: !self.waiting, files: [{ id: 17, name: 'Example.mkv', size: 101000000 }] }
          break
        }
        data = { id: 4, name: 'Blender Open Movies Collection', download_present: !self.waiting, files: [{ id: 0, name: 'Big Buck Bunny.mp4', size: 600000000 },
          { id: 1, name: 'Sintel.mp4', size: 300000000 }] }
        break
      case 'batch':
        if (url.searchParams.get('token') !== 'test-key' || url.searchParams.get('torrent_id') !== '4') throw Error('Invalid batch')
        self.batch = JSON.parse(body).file_ids
        data = self.batch.map(id => ({ file_id: id, success: !self.failBatch, url: 'https://cdn.torbox.app/' + id })).reverse()
        break
      case 'requestdl':
        if (url.searchParams.get('token') !== 'test-key') throw Error('Missing key')
        linkRequests.push(Object.fromEntries(url.searchParams))
        if (self.overrideLink?.startsWith('https://127.0.0.1:')) data = self.overrideLink
        else if (url.searchParams.get('torrent_id') === '6') {
          data = self.overrideLink || 'https://store-1.tb-cdn.io/dld/test-key/Example.mkv'
        } else {
          data = { url: 'https://cdn.torbox.app/' + (url.searchParams.has('zip_link') ? 'zip' : url.searchParams.get('file_id')) }
        }
        break
      default: throw Error('Unexpected endpoint')
    }
    return Response.json({ success: true, data, detail: path === 'createtorrent' ? self.addDetail : undefined })
  }
}
