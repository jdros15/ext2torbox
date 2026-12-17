"""Exercise Chromium's native toolbar popup and its navigation using mock TorBox data."""
import tempfile
from smoke import EXTENSION, ROOT, expect, route_ext, sync_playwright


def run(pw, profile):
    ctx = pw.chromium.launch_persistent_context(
        profile, channel='chromium', headless=True,
        args=[f'--disable-extensions-except={EXTENSION}', f'--load-extension={EXTENSION}'])
    ctx.set_default_timeout(8000)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    worker.evaluate((ROOT / 'tests' / 'mock.js').read_text())
    ctx.route('https://ext.to/**', route_ext)
    site = ctx.pages[0]
    inspector = ctx.new_page()
    inspector.goto(worker.url.replace('background.js', 'popup.html'))
    inspector.fill('#apiKey', 'test-key')
    expect(inspector.locator('#openAfterAdd')).to_be_checked()
    inspector.check('#autoDownload')
    expect(inspector.locator('#downloadAfterCache')).not_to_be_checked()
    inspector.click('#save')
    expect(inspector.locator('#manager')).to_be_visible()
    site.bring_to_front()
    host = site.locator('[data-ext-torbox]')
    views = "chrome.extension.getViews({type: 'popup'})"

    def click(direct=False):
        site.goto('https://ext.to/linux-357/')
        expect(host).to_be_visible()
        site.wait_for_function("document.querySelector('[data-ext-torbox]').offsetWidth > 200")
        box = host.bounding_box()
        host.click(position={'x': box['width'] - 16 if direct else 16, 'y': box['height'] / 2})

    def wait_for(selector):
        inspector.wait_for_function(
            f"selector => {views}[0]?.document.querySelector(selector)", arg=selector)

    def close():
        inspector.evaluate(f"() => {views}[0].close()")
        inspector.wait_for_function(f'() => !{views}.length')

    click()
    wait_for('#manager:not([hidden]) article .name')
    assert inspector.evaluate(f"() => {views}[0].document.querySelector('article .name').textContent") == 'Example.mkv'
    close()
    worker.evaluate('self.addId = 4')
    click()
    wait_for('#files:not([hidden]) .file input')
    assert inspector.evaluate(f"() => {views}[0].document.querySelectorAll('.file').length") == 2
    close()
    worker.evaluate('self.waiting = true')
    click(True)
    wait_for('#manager:not([hidden]) article progress')
    worker.evaluate('self.waiting = false')
    wait_for('#files:not([hidden]) .file input')
    site.wait_for_timeout(200)
    assert worker.evaluate('notifications.map(n => n.id)') == ['ready:4']
    assert not worker.evaluate('linkRequests')
    close()
    worker.evaluate('self.queueAdd = true')
    click(True)
    wait_for('#queue[aria-pressed=true]')
    wait_for('#manager:not([hidden]) article .name')
    assert inspector.evaluate(f"() => {views}[0].document.querySelector('article .name').textContent") == 'Linux Mint'
    close()
    print('Native popup targeted single, multiple and delayed files from both buttons')
    worker.evaluate('self.queueAdd = false')
    click(True)
    site.wait_for_timeout(500)
    assert not inspector.evaluate(f'() => {views}.length')
    inspector.reload()
    expect(inspector.locator('#files:not([hidden]) .file')).to_have_count(2)
    site.bring_to_front()
    worker.evaluate("""() => {
      self.addId = 6
      self.details = {id:6, cached:true, download_state:'cached', download_present:true,
                      files:[{id:17,name:'Example.mkv'}]}
    }""")
    click(True)
    site.wait_for_timeout(500)
    assert not inspector.evaluate(f'() => {views}.length')
    assert len(worker.evaluate('downloads')) == 1
    worker.evaluate("""() => {
      self.details = null
      self.addDetail = 'Found Cached Torrent. Using Cached Torrent.'
      self.waiting = true
    }""")
    click(True)
    site.wait_for_timeout(500)
    assert not inspector.evaluate(f'() => {views}.length')
    print('Cached direct single and multi-file requests kept the popup closed')
    worker.evaluate("""() => {
      self.addDetail = null
      self.details = self.collection = {
        id:6, name:'Example.mkv', cached:false, download_state:'downloading',
        download_present:false, progress:0.25, size:1073741824, download_speed:2097152, eta:384
      }
    }""")
    click(True)
    wait_for('article.monitor progress[value="0.25"]')
    assert worker.evaluate('linkRequests.length') == 1
    text = inspector.evaluate(f"() => {views}[0].document.querySelector('article').innerText")
    assert '25%' in text and '2 MB/s' in text and '7 min left' in text and '256 MB / 1 GB' in text, text
    worker.evaluate('self.collection.progress = 0.75')
    wait_for('article.monitor progress[value="0.75"]')
    worker.evaluate('self.collection = null; self.details = null; self.waiting = false')
    wait_for('article .state.ready')
    site.wait_for_timeout(300)
    assert worker.evaluate('notifications.map(n => n.id)') == ['ready:4', 'ready:6']
    assert len(worker.evaluate('downloads')) == 1
    assert worker.evaluate('linkRequests.length') == 1
    close()
    print('Uncached progress updated and notified once without requesting a download link')
    inspector.bring_to_front()
    inspector.reload()
    inspector.click('#settings')
    inspector.uncheck('#openAfterAdd')
    inspector.click('#save')
    expect(inspector.locator('#manager')).to_be_visible()
    site.bring_to_front()
    click()
    site.wait_for_timeout(600)
    assert not inspector.evaluate(f'() => {views}.length')
    assert len(worker.evaluate('adds')) == 9
    assert len(worker.evaluate('downloads')) == 1
    assert len(ctx.pages) == 2
    print('Opt-out and no extra tabs passed')
    ctx.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile, sync_playwright() as pw:
        run(pw, profile)
