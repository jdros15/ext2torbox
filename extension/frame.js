// Let the browser handle the attachment once. A second download would duplicate it
// if a manager captured the response and cancelled the Chrome download.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== 'delivery' || sender.id !== chrome.runtime.id || sender.tab) return
  if (new URL(message.url).protocol !== 'https:') return respond({ started: false })
  const frame = document.createElement('iframe')
  frame.sandbox = 'allow-downloads'
  frame.referrerPolicy = 'no-referrer'
  frame.src = message.url
  document.body.append(frame)
  respond({ started: true })
  setTimeout(() => {
    frame.remove()
    if (!document.querySelector('iframe')) window.close()
  }, 60000)
})
