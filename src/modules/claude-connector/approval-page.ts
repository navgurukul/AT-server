import { isLoopback } from './connector.config';

const STYLE = `
  body { margin: 0; background: #f9f4e9; color: #4a5548; font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 40px 20px; }
  h1 { font-size: 24px; line-height: 1.25; margin: 0 0 16px; }
  h2 { font-size: 16px; margin: 20px 0 4px; }
  ul { margin: 0; padding-left: 20px; }
  .card { background: #fff; border: 1px solid #d4d8d3; border-radius: 4px; padding: 24px; }
  .note { background: #f8f4e5; border-radius: 4px; padding: 12px; margin: 20px 0; }
  #google { min-height: 44px; }
  #status { min-height: 24px; margin: 12px 0 0; }
  #status.error { color: #bb3b1e; }
  a { color: #6d5542; }
`;

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ] as string,
  );
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main><div class="card"><h1>${escapeHtml(title)}</h1>${body}</div></main></body>
</html>`;
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<p>${escapeHtml(message)}</p>`);
}

/**
 * The page where a person lets Claude use their tracker. Signing in with Google here is both proof
 * of who they are and their yes, so it always needs a fresh click and never uses the website's
 * own session.
 */
export function approvalPage(params: {
  /** Allows this page's own script to run. */
  scriptNonce: string;
  googleClientId: string;
  /** Ties the Google sign-in to this one request. */
  signInNonce: string;
  requestToken: string;
  redirectUri: string;
  cancelUrl: string;
}): string {
  const destination = isLoopback(params.redirectUri)
    ? `an app on this computer (${new URL(params.redirectUri).host})`
    : new URL(params.redirectUri).host;
  const settings = JSON.stringify({
    clientId: params.googleClientId,
    nonce: params.signInNonce,
    request: params.requestToken,
  }).replace(/</g, '\\u003c');

  return layout(
    'Connect Claude to STUB',
    `
<h2>Claude will be able to</h2>
<ul>
  <li>See your own tracker, your leave days and the list of projects</li>
  <li>Add hours to your tracker, and correct entries you can still edit</li>
</ul>
<h2>Claude will not be able to</h2>
<ul>
  <li>See or change anyone else's tracker</li>
  <li>See pay, apply for leave, delete entries or use admin rights</li>
</ul>
<p>What Claude saves appears under your name and is posted in the project's channel, as usual.
Check each draft before you say yes to it.</p>
<p class="note">Continue only if you just chose Connect in Claude yourself. If someone sent you
this link, close this page.</p>
<div id="google"></div>
<p id="status" role="status">Use your NavGurukul account.</p>
<p>You will go back to <strong>${escapeHtml(destination)}</strong>.
<a href="${escapeHtml(params.cancelUrl)}">Cancel</a></p>
<script nonce="${escapeHtml(params.scriptNonce)}">
  const settings = ${settings};
  const status = document.getElementById('status');
  function show(message, isError) {
    status.textContent = message;
    status.className = isError ? 'error' : '';
  }
  async function approve(google) {
    show('Connecting...');
    try {
      const response = await fetch(location.pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request: settings.request, credential: google.credential }),
      });
      const answer = await response.json();
      if (response.ok) {
        show('Connected. Going back to Claude...');
        location.replace(answer.redirect_to);
      } else {
        show(answer.message || 'STUB could not connect Claude. Please try again.', true);
      }
    } catch {
      show('STUB did not answer. Check your connection and try again.', true);
    }
  }
  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  script.onload = function () {
    google.accounts.id.initialize({
      client_id: settings.clientId,
      nonce: settings.nonce,
      callback: approve,
    });
    google.accounts.id.renderButton(document.getElementById('google'), {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'continue_with',
      shape: 'rectangular',
    });
  };
  script.onerror = function () {
    show('Google sign-in did not load. Turn off any blocker for this page and reload it.', true);
  };
  document.head.append(script);
</script>`,
  );
}

/** Lets the page load Google's button and nothing else, and never inside another site. */
export function approvalPageHeaders(
  scriptNonce: string,
): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    // Google's sign-in window has to be able to answer this page.
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Content-Security-Policy': [
      "default-src 'none'",
      `script-src 'nonce-${scriptNonce}' https://accounts.google.com/gsi/client`,
      "style-src 'unsafe-inline' https://accounts.google.com/gsi/style",
      'frame-src https://accounts.google.com/gsi/',
      // Google's logo inside its button.
      'img-src data:',
      "connect-src 'self' https://accounts.google.com/gsi/",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}
