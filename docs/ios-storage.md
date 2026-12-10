# iOS Safari storage and backups

The collection is stored in IndexedDB on the device. This fork has no cross-device sync or server-side collection backup. A browser or operating system can remove local website data, and a lost or damaged device can make an unexported collection unrecoverable.

## Safari's seven-day storage cleanup

WebKit's Intelligent Tracking Prevention (ITP) removes script-writable website storage after seven days of Safari use without user interaction with the site. The affected storage includes:

- IndexedDB, where this app stores cards, notes, decks, review history, and settings.
- Local Storage.
- Service Worker registrations and their caches.

This is an inactivity policy, not a seven-day storage quota. A storage quota failure is a separate condition and can occur when the origin or device runs out of available storage.

WebKit documents an exemption for the first-party domain of web apps added to the Home Screen. The Home Screen web app has its own storage context, separate from Safari, and is exempt from the ITP seven-day cleanup rule. This exemption does not protect data from manual clearing, uninstalling the web app, device loss, hardware failure, or every possible storage-eviction condition.

Sources:
- [WebKit: Tracking Prevention in WebKit](https://webkit.org/tracking-prevention/), sections “7-Day Cap on All Script-Writeable Storage” and “Home Screen Web Application Domain Exempt From ITP's 7-day cap”.
- [WebKit: Updates to Storage Policy](https://webkit.org/blog/14403/updates-to-storage-policy/).

## Install as a Home Screen web app

On the iPhone:

1. Open this app's website in Safari.
2. Tap the Share button.
3. Scroll through the actions and choose **Add to Home Screen**.
4. Enable **Open as Web App** when the option is shown.
5. Tap **Add**.
6. Launch the app from the new Home Screen icon.

If **Add to Home Screen** is missing, scroll to the bottom of the Share actions, choose **Edit Actions**, and add it.

Apple's instructions: [Turn a website into an app in Safari on iPhone](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26).

### Important: Safari and the installed app have separate storage

WebKit keeps Home Screen web-app website data isolated from Safari's browser context. Data created or imported while using the site in a Safari tab may not appear in the installed Home Screen app, and data created in the installed app may not appear in Safari.

For a new collection, install the Home Screen app first and do your imports and reviews from its Home Screen icon. If you already have a collection in Safari, export a full backup from that Safari session before switching contexts, then import the backup after launching the installed app.

## Persistent storage and quota indicators

The app asks the browser for persistent storage through `navigator.storage.persist()` and displays a warning when the browser does not grant it. A `false` result means the browser has not granted that persistence protection. It does not mean an IndexedDB write has failed, and it does not mean data will be deleted on a fixed schedule.

The app also reads `navigator.storage.estimate()` when available. Usage and quota values are estimates supplied by the browser; they are informational and do not reserve space or guarantee that future writes will succeed. If a write fails because storage is full, the app displays a storage error and keeps the failed batch queued for retry.

## Back up the collection

1. Open **Settings**.
2. Choose **Import / export / backup**.
3. Export a full JSON backup.
4. Store the backup somewhere outside the device, such as a computer or a separate cloud drive.
5. Repeat after substantial imports or review activity.

A backup stored only on the same iPhone is not sufficient protection against device loss or damage. The app does not automatically upload backups.
