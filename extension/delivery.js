let creating

async function prepareFrame() {
  if (await chrome.offscreen.hasDocument()) return
  creating ??= chrome.offscreen.createDocument({
    url: 'delivery.html',
    reasons: ['IFRAME_SCRIPTING'],
    justification: 'Start a file request in an isolated frame for browser download managers to capture.'
  }).finally(() => { creating = null })
  await creating
}

export async function deliver(url, useManager) {
  if (useManager) {
    // Some integrations skip chrome.downloads jobs that carry a byExtensionId.
    // Keep the URL inside extension pages, never in the EXT tab.
    await prepareFrame()
    const result = await chrome.runtime.sendMessage({ target: 'delivery', url })
    if (!result?.started) throw new Error('Could not request manager capture. Try Copy link.')
    return { manager: true }
  }
  try {
    await chrome.downloads.download({ url, saveAs: false })
  } catch {
    throw new Error('Chrome could not start this download. Check your download settings and try again.')
  }
}
