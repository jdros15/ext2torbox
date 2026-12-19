# EXT to TorBox

A Chrome Manifest V3 extension that sends a torrent from EXT to your TorBox account without opening a tab, window, or local magnet handler.

## Install

1. Use the `extension` folder in this project, or extract `ext2torbox.zip` to a permanent folder. Chrome needs the folder to remain there.
2. Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the folder containing `manifest.json`.
3. Pin **EXT to TorBox** from Chrome's extensions menu. Click its icon, paste your key from [TorBox settings](https://torbox.app/settings), and select **Connect to TorBox**.
4. Open or refresh [EXT](https://ext.to). Click the cloud button beside a result or **Add to TorBox** after **Download Torrent** on the torrent page. The button follows EXT's current theme.

Chrome 116 or newer is required. Automatic opening of the toolbar popup requires [Chrome 127 or newer](https://developer.chrome.com/docs/extensions/reference/api/action#method-openPopup). The project has no runtime dependencies or build step.

## Optional download settings

Open the sliders icon, change the switches and select **Save changes**. Only the popup switch is on by default.

- **Open popup after adding a torrent** opens the toolbar popup for **Add to TorBox**. For **Download with TorBox**, the popup opens only for uncached or queued torrents. Cached files download without opening the popup. For a cached multi-file torrent set to **Choose in popup**, click the extension icon in the same window within two minutes to go straight to the file list.
- **Show “Download with TorBox”** adds a second button after **Add to TorBox**. On search rows, use the down-arrow icon. **Add to TorBox** only adds the torrent. **Download with TorBox** downloads a cached single file immediately. For an uncached or queued torrent, it monitors TorBox for up to seven days while Chrome is running, even if you close the popup and EXT tab.
- **Start download when caching finishes** is off by default. When it is off, Chrome shows a notification with the torrent name when TorBox finishes caching. Click the notification to open the torrent. Enable the switch to start a local download automatically instead. The setting applies to pending transfers as well as new ones. Allow Chrome notifications in your operating system to see the alerts.
- **Multiple files** defaults to **Choose in popup**. Open **Files** to pick a file, or set **Download largest file** before adding the torrent to have the largest file start automatically.
- **Cancel notification** or **Cancel auto-download** stops monitoring without deleting the torrent from TorBox. Hiding the direct-download button, changing your key or disconnecting cancels pending requests too.
- **Use download manager** gives your installed browser integration a chance to capture both manual and automatic downloads. Enable browser capture in [IDM](https://internetdownloadmanager.com/support/using_idm/starting.html) or [AB Download Manager](https://abdownloadmanager.com/docs/integration) and check that the file type is included. Capture depends on the integration. Chrome can handle the attachment if the manager passes it through. Use **Copy link** if needed.

The alarms permission lets Chrome wake the extension to check pending files. The offscreen permission lets the extension make a normal attachment request in an isolated frame, without opening a tab or putting the private download URL on EXT. Only enable capture for a manager you trust with those links.

## Manage downloads

- **Downloads** refreshes every 20 seconds while open. The focused torrent checks TorBox every five seconds during a download and displays the progress, transferred size, speed and ETA when available. The progress is for the transfer to TorBox. After the file is ready, Chrome or your download manager shows local download progress. Keep the popup open to go directly to the file list when multiple files become available.
- **Download** saves a single file directly through Chrome. If the torrent contains several files, select the download arrow beside the file you want. **Files** opens that same list. **Download ZIP** is only available inside the list for multi-file torrents. Chrome may ask where to save files depending on your browser settings.
- **Copy link** copies a fresh direct file URL to paste into a trusted download manager. For a multi-file torrent, choose **Copy link** beside the desired file. If a link expires, copy a fresh one. Keep these links private because they may contain your API key. The extension requests clipboard write access only and never reads the clipboard.
- **Copy selected links** copies one direct link per line in file-list order. Tick individual files or use **Select all** and uncheck any you want to skip. Files flagged as infected are excluded. If a link cannot be prepared, the previous clipboard contents stay intact.
- **Resume** restarts a paused torrent. **Reannounce** requests more peers. **Stop seeding** appears for seeding torrents. **Queue** lets you start a waiting item when a slot is available.
- The trash icon asks for confirmation before removing a torrent from your TorBox account. Disconnecting the extension only removes the saved API key.

## Change the EXT website

Open the extension, select the sliders icon, enter the new **EXT website**, and choose **Save changes**. Leave the key blank to keep it. Allow Chrome access to the new site when prompted. Enter the exact HTTPS hostname you use, including any subdomain. Paths and query strings are ignored. **Reset to default** restores `https://ext.to` when saved.

This setting supports a domain change with the same EXT layout and magnet endpoints. A redesign, a browser verification page, or expired page data can prevent magnet retrieval. Complete any site verification and reload the page before retrying. If TorBox times out, refresh Downloads before sending the same torrent again.

## Privacy and permissions

The extension keeps the API key in Chrome's local extension storage, restricted to trusted extension contexts. It does not sync the key or encrypt it separately. EXT receives same-origin magnet requests, and TorBox receives the selected magnet. The service worker authenticates with the TorBox API and passes file links to Chrome's download manager. Links containing your key are accepted only on [TorBox delivery domains](https://support.torbox.app/en/articles/13181686-accessing-torbox-with-nextdns). Keep links in Chrome's download history private because they can contain credentials. The extension uses scripting permission for button placement.

The manifest requests access to EXT and the TorBox API at installation. Optional HTTPS access lets you grant access to a replacement domain. The extension registers its buttons on one site at a time.

## Tests

With Python, Playwright and its Chromium build installed, run `python tests/smoke.py`. In PowerShell, set `$env:EXT_TEST_MIRROR='1'` to include domain switching with a pre-granted test host. Each test uses an isolated temporary profile, simulated EXT pages, and mock TorBox responses. Chrome downloads a small local test payload. No live account or torrent is required.

The integration follows the [TorBox torrent guide](https://api-docs.torbox.app/docs/torrents) and [TorBox API schema](https://api.torbox.app/openapi.json).

Run `python tests/restore.py` to check button recovery after document replacement, missed injection on a reopened tab, and a Chromium restart using the same temporary profile.

Run `python tests/popup.py` to check automatic opening of Chromium's toolbar popup, navigation to the added torrent, delayed file lists and the opt-out setting.

Run `python tests/automatic.py` with the additional `cryptography` package to check the direct-download controls, toolbar font and spacing, background alarms, cancellation and manager capture. This test uses a temporary local HTTPS server and a second test extension to observe the file request.
