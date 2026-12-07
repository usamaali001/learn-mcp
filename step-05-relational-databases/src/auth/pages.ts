/**
 * The three pages a person sees while an AI app (Claude, ChatGPT) connects to this server:
 *
 *   1. /login          sign in, or create an account (which also creates a personal company)
 *   2. /select-company  only for people in more than one company: which company is this connection for?
 *   3. /consent         "Allow <app> to read your company's sales data?"
 *
 * Better Auth sends the browser to each page with a SIGNED copy of the original OAuth request in the
 * query string (it ends in `sig=`). Each page sends that copy back as `oauth_query` with its form, so
 * Better Auth can resume the flow, and because it's signed, a tampered copy is refused.
 *
 * These pages are deliberately plain: no framework, no build step, no outside scripts. Anything that
 * comes from outside (an app's name, a company's name) is shown with textContent, never innerHTML, so
 * it can't inject markup.
 */

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.05rem; margin-top: 2rem; }
  label { display: block; margin-top: .75rem; font-size: .9rem; }
  input { width: 100%; box-sizing: border-box; padding: .5rem; margin-top: .25rem; font-size: 1rem; }
  button { margin-top: 1rem; padding: .55rem 1rem; font-size: 1rem; cursor: pointer; }
  .secondary { background: none; border: 1px solid #8c959f; }
  .error { color: #b42318; min-height: 1.2rem; }
  .muted { color: #59636e; font-size: .9rem; }
  ul { padding: 0; list-style: none; } li button { width: 100%; text-align: left; }
`;

// Shared browser code: send a JSON request to Better Auth with the signed OAuth query attached, then
// follow the redirect Better Auth answers with.
const SCRIPT_HELPERS = `
  const oauthQuery = location.search.slice(1);
  async function callAuth(path, body) {
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
    return data;
  }
  function follow(data, fallback) {
    if (data && data.url) location.href = data.url;
    else if (fallback) fallback();
  }
  function showError(id, error) { document.getElementById(id).textContent = error.message; }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} · Stockroom sales</title>
<style>${STYLE}</style>
</head>
<body>
${body}
<script>${SCRIPT_HELPERS}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own inline code runs, and it may only talk back to this server. frame-ancestors 'none'
      // stops another site from framing the consent page and tricking someone into clicking "Allow".
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; " +
        "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom sales</h1>
<p class="muted">An AI app wants to read your company's sales data. Sign in to continue.</p>
<form id="sign-in">
  <label>Email <input name="email" type="email" autocomplete="username" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Sign in</button>
  <p class="error" id="sign-in-error"></p>
</form>
<h2>New here? Create an account</h2>
<p class="muted">You'll get your own company, with you as its admin.</p>
<form id="sign-up">
  <label>Your name <input name="name" autocomplete="name" required maxlength="100"></label>
  <label>Email <input name="email" type="email" autocomplete="username" required></label>
  <label>Password (at least 10 characters) <input name="password" type="password" autocomplete="new-password" minlength="10" required></label>
  <button type="submit" class="secondary">Create account</button>
  <p class="error" id="sign-up-error"></p>
</form>`,
    `
  function done() { document.body.innerHTML = "<p>You're signed in. You can close this tab.</p>"; }
  document.getElementById("sign-in").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    try { follow(await callAuth("/sign-in/email", { email: form.get("email"), password: form.get("password") }), done); }
    catch (error) { showError("sign-in-error", error); }
  });
  document.getElementById("sign-up").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    try { follow(await callAuth("/sign-up/email", { name: form.get("name"), email: form.get("email"), password: form.get("password") }), done); }
    catch (error) { showError("sign-up-error", error); }
  });`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The AI app will see only this company's data until you connect again.</p>
<ul id="companies"><li class="muted">Loading…</li></ul>
<p class="error" id="error"></p>`,
    `
  (async () => {
    const list = document.getElementById("companies");
    try {
      const response = await fetch("/api/auth/organization/list", { headers: { "Accept": "application/json" } });
      if (!response.ok) throw new Error("Your sign-in has expired. Start connecting again from the AI app.");
      const companies = await response.json();
      list.replaceChildren();
      for (const company of companies) {
        const button = document.createElement("button");
        button.className = "secondary";
        button.textContent = company.name;
        button.addEventListener("click", async () => {
          try {
            await callAuth("/organization/set-active", { organizationId: company.id });
            follow(await callAuth("/oauth2/continue", { postLogin: true }));
          } catch (error) { showError("error", error); }
        });
        const item = document.createElement("li");
        item.append(button);
        list.append(item);
      }
    } catch (error) { list.replaceChildren(); showError("error", error); }
  })();`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow <span id="client">this app</span> to read your sales data?</h1>
<p>It will be able to <strong>read</strong> the sales data (customers, products and orders) of
<strong id="company">your company</strong>, acting as you. It can't change anything.</p>
<p class="muted">Requested access: <span id="scopes"></span></p>
<button id="allow">Allow</button>
<button id="deny" class="secondary">Deny</button>
<p class="error" id="error"></p>`,
    `
  const params = new URLSearchParams(location.search);
  document.getElementById("scopes").textContent = params.get("scope") || "(default)";
  (async () => {
    const clientId = params.get("client_id");
    if (clientId) {
      const response = await fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { headers: { "Accept": "application/json" } });
      const client = await response.json().catch(() => ({}));
      // The app's name comes from its own registration, so it's shown as text only.
      if (client.client_name) document.getElementById("client").textContent = client.client_name;
    }
    const session = await fetch("/api/auth/get-session", { headers: { "Accept": "application/json" } }).then((r) => r.json()).catch(() => null);
    const activeId = session && session.session && session.session.activeOrganizationId;
    const companies = await fetch("/api/auth/organization/list", { headers: { "Accept": "application/json" } }).then((r) => r.json()).catch(() => []);
    const active = Array.isArray(companies) ? companies.find((c) => c.id === activeId) : undefined;
    if (active) document.getElementById("company").textContent = active.name;
  })();
  for (const [id, accept] of [["allow", true], ["deny", false]]) {
    document.getElementById(id).addEventListener("click", async () => {
      try { follow(await callAuth("/oauth2/consent", { accept })); }
      catch (error) { showError("error", error); }
    });
  }`,
  );
}
