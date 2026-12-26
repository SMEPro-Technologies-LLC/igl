// Keep the acceptance checkout off the public domain. The managed billing
// service takes over /store only after live setup has been verified.
const publicHosts = new Set(["id-me.ai", "www.id-me.ai"]);
export async function onRequestGet({request, next}) {
  const response = await next();
  if (!publicHosts.has(new URL(request.url).hostname) || response.status !== 200) return response;
  const source = await response.text();
  const html = source
    .replace('<script defer src="/store.js"></script>', "")
    .replace(/<section id="account"[\s\S]*?<\/section>/, "")
    .replace(/<noscript>.*?<\/noscript>/, "")
    .replace('<a href="/api/store?plan=account">My account ↗</a>', '<a href="/#account">User Center ↗</a>')
    .replace("IGL Runtime · Sandbox preview", "IGL Runtime · Pricing")
    .replace('href="/api/store?plan=developer">Choose Developer →', 'href="/?plan=developer#sales">Request Developer →')
    .replace('href="/api/store?plan=business">Choose Business →', 'href="/?plan=business#sales">Request Business →')
    .replace("USD · Test payments only · Cancel monthly renewal in My account.", "Monthly prices in USD. Contact sales to activate a paid plan.");
  if (html.includes("/api/store") || html.includes("/store.js") || html.includes("payment-form\"")) {
    return Response.redirect(new URL("/#sales", request.url).href, 302);
  }
  return new Response(html, {headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","x-frame-options":"DENY"}});
}
