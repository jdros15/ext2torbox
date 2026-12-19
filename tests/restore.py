"""Exercise missed injection and browser restarts with a temporary Chromium profile."""
import tempfile
from smoke import EXTENSION, expect, route_ext, sync_playwright


def launch(pw, profile):
    ctx = pw.chromium.launch_persistent_context(
        profile, channel='chromium', headless=True,
        args=[f'--disable-extensions-except={EXTENSION}', f'--load-extension={EXTENSION}'])
    ctx.set_default_timeout(5000)
    ctx.route('https://ext.to/**', route_ext)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    return ctx, worker


def check_registration(worker):
    assert worker.evaluate("""async () => {
      for (let i = 0; i < 50; i++) {
        const [script] = await chrome.scripting.getRegisteredContentScripts({ids: ['ext-buttons']})
        if (script?.runAt === 'document_start' && script.matches[0] === 'https://ext.to/*') return true
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return false
    }""")


def run(pw, profile):
    ctx, worker = launch(pw, profile)
    check_registration(worker)
    site = ctx.new_page()
    site.goto('https://ext.to/browse/')
    controls = site.locator('[data-ext-torbox]')
    expect(controls).to_have_count(1)
    # Replacing the root delivers a mutation whose target is the document.
    site.evaluate("""() => {
      const root = document.documentElement.cloneNode(true)
      root.querySelector('[data-ext-torbox]').remove()
      document.documentElement.replaceWith(root)
    }""")
    expect(controls).to_have_count(1)
    print('Recovered after document replacement')
    site.close()

    # Simulate reopening a tab while the early content script is unavailable.
    worker.evaluate("chrome.scripting.unregisterContentScripts({ids: ['ext-buttons']})")
    site = ctx.new_page()
    site.goto('https://ext.to/browse/')
    expect(site.locator('.search-magnet-btn + [data-ext-torbox]')).to_have_count(1)
    print('Reopened tab recovered without early injection')
    ctx.close()

    ctx, worker = launch(pw, profile)
    check_registration(worker)
    site = ctx.pages[0]
    site.goto('https://ext.to/linux-357/')
    expect(site.locator('.download-btn-file + [data-ext-torbox]')).to_have_count(1)
    site.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}))")
    site.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    expect(site.locator('[data-ext-torbox]')).to_have_count(1)
    print('Startup restored registration and buttons without duplicates')
    ctx.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile, sync_playwright() as pw:
        run(pw, profile)
