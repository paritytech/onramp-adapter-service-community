const STYLE =
  ':root{--page:#f7f7f8;--ink:#0b0c0f;--muted:#585b62}' +
  '@media(prefers-color-scheme:dark){:root{--page:#0b0c0f;--ink:#f4f4f5;--muted:#8c8f98}}' +
  'body{margin:0;min-height:100vh;min-height:100dvh;box-sizing:border-box;padding:24px;' +
  'display:grid;place-content:center;justify-items:center;gap:8px;text-align:center;' +
  'background:var(--page);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,sans-serif}' +
  'svg{width:56px;height:56px;margin-bottom:8px}' +
  'h1{margin:0;font-size:24px;line-height:32px;font-weight:600}' +
  'p{margin:0;font-size:16px;line-height:20px;color:var(--muted)}';

const TICK =
  '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true">' +
  '<circle cx="24" cy="24" r="24" fill="#dadbe0"/>' +
  '<path d="M16 24.5l5.5 5.5L32 19" stroke="#0b0c0f" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** The page `GET /meld/return` serves once the provider is done with the buyer. */
export function returnPage(sell: boolean): string {
  const line = sell ? 'Return to the app to finish your withdrawal.' : 'Return to the app to see your top-up.';
  // The app build that frames this page is still live and waits for this message.
  const message = sell ? 'meld:verified' : 'meld:paid';
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light dark">' +
    '<title>Done here</title>' +
    `<style>${STYLE}</style></head>` +
    `<body>${TICK}<h1>Done here</h1><p>${line}</p>` +
    `<script>try{window.parent.postMessage({type:"${message}"},"*")}catch(e){}</script>` +
    '</body></html>'
  );
}
