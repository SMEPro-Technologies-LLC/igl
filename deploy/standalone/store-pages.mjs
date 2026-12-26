const support='<a href="mailto:support@smeprotech.com">support@smeprotech.com</a>';
export function legal(path){
  const billing=path==="/store/terms";
  const title=billing?"Subscription terms":"Privacy notice";
  const body=billing?`<p>When you subscribe, you authorize SMEPro Technologies, LLC to charge your card today and each month until you cancel. Choose a plan you are authorized to purchase for yourself or your organization.</p>
  <h2>What you get</h2>
  <p>Developer costs $99 USD per month for 100,000 API requests. Business costs $499 USD per month for 1,000,000 API requests. Each plan includes one hosted IGL workspace with API access. Access begins after payment verification. Each authenticated request counts toward your paid period’s limit. When you reach it, requests pause until the next paid period. No overage fees apply.</p>
  <h2>Renewal and cancellation</h2>
  <p>Finix processes your card automatically. To stop future monthly charges, open <a href="/store/login?plan=account">My account</a>, select Cancel renewal and confirm before your next renewal. There is no cancellation fee. You keep access through the paid period. Access can pause if payment fails or is reversed.</p>
  <h2>Refunds and help</h2>
  <p>Email ${support} to request a refund or get help canceling. We review requests individually. Cancellation does not automatically refund prior payments. Your rights under applicable law remain in effect. Never send card information or API keys by email.</p>
  <p>Use your workspace only with data and actions you have authority to manage. Protect your sign-in and API keys.</p>`:
  `<p>SMEPro Technologies, LLC operates ID-ME.AI and uses the information below to provide your workspace, manage access, process subscriptions and resolve problems.</p>
  <h2>Sign-in and workspace</h2><p>GitHub supplies an account identifier and verified email for sign-in. We use secure cookies for sign-in and your session. Cloudflare hosts the service and stores workspace settings, submitted data, workspace API key hashes, usage counts and governance records including audit events and receipts. Hosting and security services may process network and device details.</p>
  <h2>Payments</h2><p>Finix collects card details through its payment form. We send your billing name, email, plan, amount and workspace reference to Finix. Our billing records include consent, payment and subscription references, invoices and status. The workspace does not store your full card number or security code.</p>
  <h2>Records and your choices</h2><p>We use these records to operate the service, verify transactions, secure accounts, investigate disputes and meet recordkeeping obligations. Cancellation ends renewals. It does not erase the workspace or its history. To request access, correction or deletion, contact ${support}. Some billing, audit or legal records may need to be retained.</p>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · ID-ME.AI</title>
  <style>body{margin:auto;padding:48px 6%;max-width:700px;font:17px/1.65 system-ui;background:#0a0a0c;color:#e7e6ed}a{color:#c9b7ff}h1{margin:48px 0 0;line-height:1.2}h2{font-size:21px;margin:32px 0 0}small{color:#bbb}</style>
  <nav><a href="/store">ID-ME.AI · Plans</a> &nbsp; <a href="/store/terms">Terms</a> &nbsp; <a href="/store/privacy">Privacy</a></nav><main><h1>${title}</h1><small>Effective December 26, 2026</small>${body}</main></html>`;
}
export function checkout(source,terms,privacy){
  const html=source.replace('src="/store.js"','src="/store/client.js" data-live="true"')
    .replaceAll('/api/store?','/store/login?').replace("Sandbox preview","Monthly plans")
    .replace("Sandbox · Signing in","Signing in").replace("Test payments only","Billed monthly until canceled")
    .replace('<label id="agreement"', '<div id="billing-name" hidden><label>First name<input id="first" maxlength="60" autocomplete="given-name" required></label><label>Last name<input id="last" maxlength="60" autocomplete="family-name" required></label></div><label id="agreement"')
    .replace("Use a Finix test card only.",`Cancel before renewal at no charge. <a href="${privacy}" target="_blank" rel="noopener">Privacy notice</a>`)
    .replace('<p id="workspace" hidden></p>',`<p id="workspace" hidden></p><button class="secondary" id="rotate" hidden>Create or replace API key</button><pre id="key" style="white-space:pre-wrap;overflow-wrap:anywhere" hidden></pre><button class="secondary" id="logout">Sign out</button>`)
    .replace('Billing help ↗</a>',`Billing help ↗</a><a href="${terms}">Terms</a><a href="${privacy}">Privacy</a>`)
    .replace('<a href="/#sales">Billing help','<a href="mailto:support@smeprotech.com">Billing help');
  if(!html.includes('data-live="true"')||!html.includes('id="billing-name"')||/test card|\/api\/store|Sandbox preview/.test(html))throw Error("Unexpected checkout template");
  return html;
}
