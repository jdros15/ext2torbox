export const DEFAULT_SITE = 'https://ext.to'

export function siteOrigin(value) {
  const input = value.trim()
  let url
  try {
    url = new URL(input.includes('://') ? input : 'https://' + input)
  } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.port || !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(url.hostname) ||
      url.hostname === 'api.torbox.app') {
    throw new Error('Enter an HTTPS domain such as https://ext.to.')
  }
  return url.origin
}

export function isMagnet(value) {
  if (typeof value !== 'string' || value.length > 65536 || !/^magnet:\?/i.test(value)) return false
  return new URL(value).searchParams.getAll('xt').some(xt =>
    /^urn:(btih:([0-9a-f]{40}|[a-z2-7]{32})|btmh:1220[0-9a-f]{64})$/i.test(xt))
}
