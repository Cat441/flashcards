// Marker the Cloudflare Worker injects into the HTML it serves, so the
// client can tell Worker-served pages from static hosting (GitHub Pages,
// `vite dev`) without making a request: a probe request that 404s is logged
// by the browser even when the fetch is caught, so the client must not
// probe at all when the marker is absent. One build artifact is deployed
// to both hosts, so a build-time flag cannot tell them apart; a runtime
// marker from the serving host can.
export const WORKER_SYNC_META_NAME = 'worker-sync';

export const WORKER_SYNC_META_TAG = `<meta name="${WORKER_SYNC_META_NAME}" content="1">`;

/** Insert the Worker marker before `</head>`, or prepend it when there is no head close tag. Idempotent. */
export function injectWorkerSyncMarker(html: string): string {
  if (html.includes(WORKER_SYNC_META_TAG)) return html;
  if (html.includes('</head>')) return html.replace('</head>', `${WORKER_SYNC_META_TAG}</head>`);
  return WORKER_SYNC_META_TAG + html;
}
