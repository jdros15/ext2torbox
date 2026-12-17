"""Run with Python Playwright and its Chromium build. No live account is used."""
import hashlib
import json
import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / 'extension'
MAGNET = 'magnet:?xt=urn:btih:' + 'a' * 40 + '&dn=Linux'
SEARCH = """<!DOCTYPE html>
<meta name="csrf-token" content="session">
<style>
.btn-blocks { font: 16px/32px Arial; }
.btn-blocks a { display: inline-block; vertical-align: top; height: 23px; line-height: 23px; }
</style>
<script>window.searchPageToken = "listing";</script>
<table><tr><td><a class="torrent-title-link" href="/linux-357/">Linux</a>
<div class="btn-blocks"><a class="dwn-btn search-magnet-btn" data-id="357"
href="javascript:void(0)">Magnet</a></div></td></tr></table>"""
DETAIL = """<!DOCTYPE html>
<style>
body { background: #252933; font: 12px Arial; }
.toolbar { display: flex; gap: 6px; }
.toolbar a { display: inline-flex; align-items: center; justify-content: center;
    background: #1673bc; color: white; border-radius: 3px; height: 37px;
    padding: 0 15px; font-weight: 700; text-transform: uppercase; }
[data-theme="light"] .toolbar a { background: #d0eeff; color: #0c2844; height: 41px; border-radius: 9px; }
</style>
<script>window.csrfToken='session';window.pageToken='details';</script>
<div class="toolbar"><a class="download-btn-magnet" href="javascript:void(0)">Magnet</a>
<a>Copy</a><a class="download-btn-file" href="/never">Download Torrent</a></div>"""


def route_ext(route):
    req = route.request
    path = urlsplit(req.url).path
    if path.startswith('/ajax/'):
        form = parse_qs(req.post_data)
        search = path == '/ajax/getSearchMagnet.php'
        token = 'listing' if search else 'details'
        assert search or path == '/ajax/getTorrentMagnet.php'
        assert form['torrent_id'] == ['357'] and form['sessid'] == ['session']
        text = f"357|{form['timestamp'][0]}|{token}"
        assert form['hmac'] == [hashlib.sha256(text.encode()).hexdigest()]
        assert 'test-key' not in req.post_data
        route.fulfill(json={'success': True, 'url': MAGNET})
    else:
        html = DETAIL if path == '/linux-357/' else SEARCH
        if path == '/legacy/':
            html = SEARCH.replace('searchPageToken', 'missing')
        if path == '/titles/':
            html = SEARCH.split('<div')[0] + '</td></tr></table>'
        route.fulfill(content_type='text/html', body=html)


def snapshot(page, name):
    if folder := os.getenv('EXT_SCREENSHOTS'):
        page.locator('body').screenshot(path=str(Path(folder) / (name + '.png')))


def run(playwright, directory, extension=EXTENSION):
    context = playwright.chromium.launch_persistent_context(
        directory, channel="chromium", headless=True, downloads_path=Path(directory) / 'downloads',
        args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"])
    context.set_default_timeout(5000)
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
    worker.evaluate((ROOT / 'tests' / 'mock.js').read_text())
    errors = []
    context.on('weberror', lambda e: errors.append(str(e.error)))
    context.route('https://ext.to/**', route_ext)
    page = context.pages[0]
    # Keep the user's actual clipboard untouched.
    page.add_init_script("""navigator.clipboard.writeText = async url => { window.copied = url }""")
    page.goto(worker.url.replace('background.js', 'popup.html'))
    expect(page.locator('#setup')).to_be_visible()
    snapshot(page, 'setup')
    page.fill('#apiKey', 'bad-key')
    page.click('#save')
    expect(page.locator('#notice')).to_contain_text('rejected')
    assert not worker.evaluate('async () => (await chrome.storage.local.get()).apiKey')
    page.fill('#apiKey', 'test-key')
    page.click('#save')
    expect(page.locator('article')).to_have_count(4)
    assert worker.evaluate("""async () => {
        const [script] = await chrome.scripting.getRegisteredContentScripts({ids: ['ext-buttons']})
        return script.runAt
    }""") == 'document_start'
    snapshot(page, 'downloads')
    print('Setup and authentication passed')

    site = context.new_page()
    opened = []
    context.on('page', lambda tab: opened.append(tab))
    for i, path in enumerate(['/browse/', '/linux-357/', '/legacy/', '/titles/'], 1):
        site.goto('https://ext.to' + path)
        host = site.locator('a + span')
        expect(host).to_have_count(1)
        if path == '/browse/':
            native = site.locator('.search-magnet-btn').bounding_box()
            compact = host.bounding_box()
            assert compact['height'] == native['height']
            assert abs(compact['y'] - native['y']) < 0.5
        if path == '/linux-357/':
            expect(site.locator('.download-btn-file + [data-ext-torbox]')).to_have_count(1)
            snapshot(site, 'toolbar')
            for theme in ['light', 'dark']:
                site.evaluate('theme => document.documentElement.dataset.theme = theme', theme)
                site.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                assert worker.evaluate("""async () => {
                    const [tab] = await chrome.tabs.query({url: 'https://ext.to/*'})
                    const [test] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => {
                      const anchor = document.querySelector('.download-btn-file')
                      const button = chrome.dom.openOrClosedShadowRoot(anchor.nextElementSibling).querySelector('button')
                      const props = ['backgroundColor', 'color', 'borderRadius', 'fontWeight', 'textTransform', 'height']
                      return props.every(p => getComputedStyle(anchor)[p] === getComputedStyle(button)[p])
                    }})
                    return test.result
                }""")
            site.evaluate("""() => {
                const file = document.querySelector('.download-btn-file')
                file.replaceWith(file.cloneNode(true))
            }""")
            expect(site.locator('.download-btn-file + [data-ext-torbox]')).to_have_count(1)
            print('Button order and live styling passed')
        host.click()
        expect(site.locator('body > span')).to_have_count(1)
        assert worker.evaluate('adds') == [MAGNET] * i, worker.evaluate('adds')
        assert site.url == 'https://ext.to' + path
    site.evaluate("""url => {
      const a = document.createElement('a')
      a.href = url
      a.textContent = 'Direct'
      document.body.append(a)
    }""", MAGNET)
    site.locator('body > a + span').click()
    page.wait_for_timeout(200)
    assert worker.evaluate('adds') == [MAGNET] * 5
    assert not opened
    print('Search, detail, legacy, title-only and dynamic magnets passed without navigation')

    page.bring_to_front()
    single = page.locator('article').filter(has_text='Example.mkv')
    expect(page.locator('#manager')).not_to_contain_text('ZIP')
    single.get_by_role('button', name='Download', exact=True).click()
    expect(page.locator('#notice')).to_contain_text('sent to Chrome')
    assert worker.evaluate('linkRequests') == [
        {'torrent_id': '6', 'append_name': 'true', 'file_id': '17', 'token': 'test-key'}]
    page.wait_for_function("""async () => (await chrome.downloads.search({state: 'complete'}))
        .some(item => item.bytesReceived === 14)""")
    single.get_by_role('button', name='Copy link').click()
    expect(page.locator('#notice')).to_contain_text('Link copied')
    assert page.evaluate('window.copied') == 'https://store-1.tb-cdn.io/dld/test-key/Example.mkv'
    assert len(worker.evaluate('downloads')) == 1
    worker.evaluate("self.overrideLink = 'https://tb-cdn.io.example/test-key'")
    single.get_by_role('button', name='Download', exact=True).click()
    expect(page.locator('#notice')).to_contain_text('outside TorBox')
    assert len(worker.evaluate('downloads')) == 1
    single.get_by_role('button', name='Files').click()
    expect(page.locator('.file')).to_have_count(1)
    expect(page.locator('#zip')).to_be_hidden()
    page.click('#back')
    print('Direct file ID, native download and untrusted link rejection passed')
    page.locator('article').filter(has_text='Blender').get_by_role('button', name='Copy link').click()
    expect(page.locator('.file')).to_have_count(2)
    page.locator('.file').last.get_by_role('button', name='Copy link').click()
    expect(page.locator('#notice')).to_contain_text('Link copied')
    assert page.evaluate('window.copied') == 'https://cdn.torbox.app/1'
    assert len(worker.evaluate('downloads')) == 1
    print('Single and multi-file link copying without starting downloads passed')
    page.click('#back')
    page.locator('article').filter(has_text='Blender').get_by_role('button', name='Download', exact=True).click()
    expect(page.locator('.file')).to_have_count(2)
    assert len(worker.evaluate('downloads')) == 1
    checks = page.locator('.file input')
    expect(checks).to_have_count(2)
    expect(page.locator('#copySelected')).to_be_disabled()
    checks.last.check()
    assert page.locator('#selectAll').evaluate('el => el.indeterminate')
    page.click('#copySelected')
    expect(page.locator('#notice')).to_contain_text('Link copied')
    assert page.evaluate('window.copied') == 'https://cdn.torbox.app/1'
    page.check('#selectAll')
    expect(page.locator('#selectionCount')).to_have_text('2 of 2')
    worker.evaluate('self.failBatch = true')
    page.click('#copySelected')
    expect(page.locator('#notice')).to_contain_text('Nothing was copied')
    assert page.evaluate('window.copied') == 'https://cdn.torbox.app/1'
    worker.evaluate('self.failBatch = false')
    page.click('#copySelected')
    expect(page.locator('#notice')).to_contain_text('2 links copied')
    assert worker.evaluate('batch') == [0, 1]
    assert page.evaluate('window.copied') == 'https://cdn.torbox.app/0\nhttps://cdn.torbox.app/1'
    assert len(worker.evaluate('downloads')) == 1
    page.uncheck('#selectAll')
    expect(page.locator('#copySelected')).to_be_disabled()
    print('Single selection, select all, batch order and clipboard preservation passed')
    snapshot(page, 'files')
    page.locator('.file button').first.click()
    expect(page.locator('#notice')).to_contain_text('sent to Chrome')
    page.click('#zip')
    page.wait_for_timeout(100)
    assert worker.evaluate('downloads') == [
        'https://store-1.tb-cdn.io/dld/test-key/Example.mkv',
        'https://cdn.torbox.app/0', 'https://cdn.torbox.app/zip']
    page.click('#back')
    page.click('text=Resume')
    expect(page.locator('#notice')).to_contain_text('Resume requested')
    page.locator('button[title="Delete"]').first.click()
    page.click('dialog button[value="cancel"]')
    assert len(worker.evaluate('controls')) == 1
    page.locator('button[title="Delete"]').first.click()
    page.click('dialog button[value="delete"]')
    expect(page.locator('#notice')).to_contain_text('Removed')
    page.click('#queue')
    page.click('text=Start now')
    expect(page.locator('#notice')).to_contain_text('Start requested')
    assert worker.evaluate('controls') == [
        {'torrent_id': 5, 'operation': 'resume'}, {'torrent_id': 3, 'operation': 'delete'},
        {'queued_id': 7, 'operation': 'start'}]
    assert not opened
    print('File, ZIP, resume, delete confirmation and queue controls passed')

    worker.evaluate("""self.collection = {
        id: 4, name: 'Open Movie Collection '.repeat(6), download_present: true,
        files: Array.from({length: 24}, (_, i) => ({id: i * 3, name: 'Collection/Part-' + (i+1) + '.mp4',
                                           size: 400000000, infected: i === 8}))
    }""")
    page.click('#torrents')
    page.locator('article').filter(has_text='Blender').get_by_role('button', name='Files').click()
    expect(page.locator('.file input')).to_have_count(23)
    expect(page.locator('#zip')).to_be_hidden()
    for index in (0, 4, 22):
        page.locator('.file input').nth(index).check()
    page.click('#copySelected')
    expect(page.locator('#notice')).to_contain_text('3 links copied')
    assert worker.evaluate('batch') == [0, 12, 69]
    assert page.evaluate('document.body.scrollHeight <= 600')
    snapshot(page, 'collection')
    page.click('#back')
    print('Large list, non-contiguous selection and flagged file exclusion passed')

    page.click('#settings')
    page.fill('#site', 'http://invalid.test')
    page.click('#save')
    expect(page.locator('#notice')).to_contain_text('HTTPS')
    page.click('#reset')
    page.click('#save')
    expect(page.locator('#manager')).to_be_visible()
    if extension != EXTENSION:
        context.route('https://mirror.example/**', route_ext)
        mirror = context.new_page()
        mirror.goto('https://mirror.example/browse/')
        assert mirror.locator('a + span').count() == 0
        page.bring_to_front()
        page.click('#settings')
        page.fill('#site', 'mirror.example/browse/')
        page.click('#save')
        expect(page.locator('#manager')).to_be_visible()
        expect(site.locator('a + span')).to_have_count(0)
        expect(mirror.locator('a + span')).to_have_count(1)
        mirror.bring_to_front()
        mirror.reload()
        mirror.locator('a + span').click()
        expect(mirror.locator('body > span')).to_have_count(1)
        assert len(worker.evaluate('adds')) == 6
        site.reload()
        page.bring_to_front()
        expect(site.locator('a + span')).to_have_count(0)
        print('Domain change, open pages and reload passed')
    page.click('#settings')
    page.click('#disconnect')
    expect(page.locator('#apiKey')).to_be_empty()
    assert not worker.evaluate('async () => (await chrome.storage.local.get()).apiKey')
    assert not errors, errors
    print('Settings, validation and key removal passed')
    context.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile, sync_playwright() as pw:
        if os.getenv('EXT_TEST_MIRROR'):
            # Headless Chromium cannot display the native permission dialog.
            copy = shutil.copytree(EXTENSION, Path(profile) / 'build')
            manifest = copy / 'manifest.json'
            data = json.loads(manifest.read_text())
            data['host_permissions'].append('https://mirror.example/*')
            manifest.write_text(json.dumps(data))
            run(pw, Path(profile) / 'browser', copy)
        else:
            run(pw, profile)
