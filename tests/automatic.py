"""Browser tests for automatic downloads and capture. Requires playwright and cryptography."""
import base64
import datetime
import hashlib
import http.server
import json
import ssl
import tempfile
import threading
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from smoke import EXTENSION, ROOT, expect, route_ext, snapshot, sync_playwright

TOOLBAR = """<!DOCTYPE html>
<script>window.csrfToken='session';window.pageToken='details';</script>
<style>
body { background: #252933; font: 14px Arial; padding:16px }
a { display:inline-block; background:#1673bc; color:white; border-radius:3px;
    padding:0 14px; line-height:37px; vertical-align:middle; margin-right:3px }
a span { font: bold 12px 'Segoe UI'; text-transform: uppercase }
</style>
<a class="download-btn-magnet">Magnet</a>
<a>Copy</a>
<a class="download-btn-file"><span>Download Torrent</span></a>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Disposition', 'attachment; filename="fixture.txt"')
        self.send_header('Content-Length', '9')
        self.end_headers()
        self.wfile.write(b'file data')


def local_server(directory):
    # Trust this ephemeral test server only in the disposable test browser.
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, 'localhost')])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now).not_valid_after(now + datetime.timedelta(hours=1))
            .sign(key, hashes.SHA256()))
    path = directory / 'localhost.pem'
    path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption()) + cert.public_bytes(serialization.Encoding.PEM))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(path)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    public = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return server, base64.b64encode(hashlib.sha256(public).digest()).decode()


def run(pw, directory):
    server, pin = local_server(directory)
    observer = directory / 'observer'
    observer.mkdir()
    (observer / 'manifest.json').write_text(json.dumps({
        'name': 'Test capture', 'version': '1.0', 'manifest_version': 3,
        'permissions': ['webRequest', 'downloads'], 'host_permissions': ['https://127.0.0.1/*'],
        'background': {'service_worker': 'observer.js'}
    }))
    (observer / 'observer.js').write_text("""
        self.seen = []
        chrome.webRequest.onBeforeRequest.addListener(r => seen.push(r.type), {urls:['https://127.0.0.1/*']})
        chrome.downloads.onCreated.addListener(r => {
          if (r.url.startsWith('https://127.0.0.1:')) seen.push(r.byExtensionId || 'browser')
        })
    """)
    extensions = f'{EXTENSION},{observer}'
    ctx = pw.chromium.launch_persistent_context(
        directory / 'profile', channel='chromium', headless=True, downloads_path=directory / 'downloads',
        args=[f'--load-extension={extensions}', f'--disable-extensions-except={extensions}',
              f'--ignore-certificate-errors-spki-list={pin}'])
    ctx.set_default_timeout(5000)
    while len(ctx.service_workers) < 2:
        ctx.wait_for_event('serviceworker')
    worker = next(w for w in ctx.service_workers if w.url.endswith('background.js'))
    capture = next(w for w in ctx.service_workers if w.url.endswith('observer.js'))
    worker.evaluate((ROOT / 'tests/mock.js').read_text())
    ctx.route('https://ext.to/**', route_ext)
    ctx.route('https://ext.to/sample-357/', lambda r: r.fulfill(content_type='text/html', body=TOOLBAR))
    popup = ctx.pages[0]
    popup.goto(worker.url.replace('background.js', 'popup.html'))
    popup.fill('#apiKey', 'test-key')
    assert not popup.is_checked('#autoDownload') and not popup.is_checked('#useManager')
    popup.click('#save')
    expect(popup.locator('#manager')).to_be_visible()
    site = ctx.new_page()
    site.goto('https://ext.to/sample-357/')
    host = site.locator('[data-ext-torbox]')
    expect(host).to_be_visible()
    initial_width = host.bounding_box()['width']

    popup.bring_to_front()
    popup.click('#settings')
    popup.check('#autoDownload')
    assert not popup.is_checked('#downloadAfterCache')
    popup.check('#downloadAfterCache')
    snapshot(popup, 'options')
    popup.click('#save')
    expect(popup.locator('#manager')).to_be_visible()
    site.bring_to_front()
    site.wait_for_function("width => document.querySelector('[data-ext-torbox]').offsetWidth > width + 50", arg=initial_width)
    snapshot(site, 'direct')
    layout = worker.evaluate("""async () => {
        const [tab] = await chrome.tabs.query({url:'https://ext.to/*'})
        const [check] = await chrome.scripting.executeScript({target:{tabId:tab.id}, func:()=>{
          const file = document.querySelector('.download-btn-file')
          const [add,direct] = chrome.dom.openOrClosedShadowRoot(file.nextElementSibling).querySelectorAll('button')
          const native = file.querySelector('span')
          const [a,b,c,d] = [file.previousElementSibling,file,add,direct].map(el=>el.getBoundingClientRect())
          return { gaps:[b.left-a.right,c.left-b.right,d.left-c.right],
              font:['fontFamily','fontWeight','fontSize','textTransform'].every(p=>
                getComputedStyle(native)[p] === getComputedStyle(direct)[p]), label:direct.title }
        }})
        return check.result
    }""")
    assert max(layout['gaps']) - min(layout['gaps']) < 0.1 and layout['font'], layout
    assert layout['label'] == 'Download with TorBox'
    print('Native gaps and nested font passed', layout)
    box = host.bounding_box()

    def click(direct=True):
        host.click(position={'x': box['width'] - 20 if direct else 20, 'y': 18})
        site.wait_for_timeout(300)

    click(False)
    assert len(worker.evaluate('adds')) == 1 and not worker.evaluate('downloads')
    click()
    assert len(worker.evaluate('downloads')) == 1
    print('Add only and immediate download passed')

    def reset():
        site.reload()
        expect(host).to_be_visible()
        site.wait_for_timeout(100)

    reset()
    worker.evaluate("self.waiting = true")
    click()
    assert len(worker.evaluate('downloads')) == 1
    assert worker.evaluate('async () => (await chrome.alarms.getAll()).length') == 1
    worker.evaluate("""async () => {
      self.waiting = false
      const [alarm] = await chrome.alarms.getAll()
      await chrome.alarms.create(alarm.name, {when:Date.now()+150})
    }""")
    site.wait_for_timeout(800)
    assert len(worker.evaluate('downloads')) == 2
    assert not worker.evaluate('notifications')
    print('Delayed download via Chrome alarm passed')
    reset()
    worker.evaluate("self.waiting = true")
    click()
    popup.bring_to_front()
    popup.click('#refresh')
    popup.click('text=Cancel auto-download')
    expect(popup.locator('#notice')).to_contain_text('torrent stays')
    assert worker.evaluate('async () => (await chrome.alarms.getAll()).length') == 0
    assert not worker.evaluate('controls')
    assert len(worker.evaluate('downloads')) == 2
    print('Cancelling an automatic download leaves TorBox untouched')
    worker.evaluate("self.waiting = false")
    site.bring_to_front()
    reset()
    worker.evaluate('self.addId = 4')
    click()
    assert len(worker.evaluate('downloads')) == 2
    assert worker.evaluate('async () => (await chrome.storage.local.get("autoNote")).autoNote')
    popup.bring_to_front()
    popup.click('#settings')
    popup.select_option('#multiFile', 'largest')
    popup.check('#useManager')
    popup.click('#save')
    expect(popup.locator('#manager')).to_be_visible()
    site.bring_to_front()
    reset()
    worker.evaluate("self.overrideLink = 'https://127.0.0.1:" + str(server.server_port) + "/fixture.txt'")
    click()
    site.wait_for_timeout(800)
    assert worker.evaluate('linkRequests.at(-1).file_id') == '0'
    assert capture.evaluate('seen') == ['sub_frame', 'browser'], capture.evaluate('seen')
    assert len(worker.evaluate('downloads')) == 2
    assert len(ctx.pages) == 2
    print('Multi-file choice and manager-visible request without new tabs passed')

    popup.bring_to_front()
    popup.click('#settings')
    popup.uncheck('#downloadAfterCache')
    popup.uncheck('#openAfterAdd')
    popup.click('#save')
    expect(popup.locator('#manager')).to_be_visible()
    site.bring_to_front()
    reset()
    worker.evaluate('self.waiting = true')
    link_count = worker.evaluate('linkRequests.length')
    click()
    worker.evaluate("""async () => {
      self.waiting = false
      const [alarm] = await chrome.alarms.getAll()
      await chrome.alarms.create(alarm.name, {when:Date.now()+150})
    }""")
    site.wait_for_timeout(800)
    assert worker.evaluate('notifications.map(n => n.id)') == ['ready:4']
    assert worker.evaluate('linkRequests.length') == link_count
    assert capture.evaluate('seen') == ['sub_frame', 'browser']
    assert worker.evaluate('async () => (await chrome.alarms.getAll()).length') == 0
    print('Background notification passed without manager handoff, including largest-file mode')
    ctx.close()
    server.shutdown()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, sync_playwright() as playwright:
        run(playwright, Path(tmp))
