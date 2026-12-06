import { base64url, EncryptJWT, jwtDecrypt } from 'jose';
import * as oidc from 'openid-client';

const site = 'https://officecraft.lefthanddev.com';
const issuer = new URL('https://login.lefthanddev.com/auth/v1/');
const stagingSite = 'http://localhost:18706';
const stagingIssuer = new URL('https://localhost:18443/auth/v1/');
const signupStage = new URL('https://localhost:18445/auth/v1/');
const loginCookie = '__Host-officecraft-login';
const sessionCookie = '__Host-officecraft-session';
const loginLifetime = 10 * 60;
const sessionLifetime = 8 * 60 * 60;
const accountEmail = /^[a-z0-9]+(?:[.-][a-z0-9]+)*@lefthanddev\.com$/;
const jwtAlgorithms = { keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'] };
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'strict-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

function accountSettings(env, origin) {
  const staging = origin === stagingSite && env.OFFICECRAFT_STAGING === '1';
  if (!staging && (origin !== site || !env.LHD_CLIENT_SECRET)) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(env.OFFICECRAFT_SESSION_KEY ?? '')) return null;
  const key = base64url.decode(env.OFFICECRAFT_SESSION_KEY);
  if (key.length !== 32) return null;
  return {
    key,
    issuer: staging ? (env.LHD_FIRST_PARTY_SIGNUP === '1' ? signupStage : stagingIssuer) : issuer,
    signupUrl: env.LHD_FIRST_PARTY_SIGNUP === '1'
      ? (staging ? signupStage.origin : 'https://lefthanddev.com') + '/signup/?source=officecraft'
      : 'https://lefthanddev.com/signup',
    clientId: staging ? 'lhd-officecraft-staging' : 'officecraft',
    authentication: staging ? oidc.None() : oidc.ClientSecretBasic(env.LHD_CLIENT_SECRET),
    callback: origin + '/account/callback',
    unified: env.LHD_UNIFIED_ACCOUNT_FLOW === '1',
  };
}

function validEmail(email, settings) {
  return typeof email === 'string' && (settings.unified
    ? email.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
    : accountEmail.test(email));
}

function cookie(name, value, lifetime) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${lifetime}`;
}

function seal(key, name, claims, lifetime) {
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setAudience(name)
    .setExpirationTime(Math.floor(Date.now() / 1000) + lifetime)
    .encrypt(key);
}

async function openCookie(key, request, name) {
  const value = request.headers.get('Cookie')?.split(';').map(part => part.trim())
    .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  if (!value) return null;
  try {
    const { payload } = await jwtDecrypt(value, key, { ...jwtAlgorithms, audience: name, requiredClaims: ['exp'] });
    return payload;
  } catch {
    return null;
  }
}

async function configuration({ issuer, clientId, authentication }) {
  const config = await oidc.discovery(issuer, clientId, undefined, authentication);
  const metadata = config.serverMetadata();
  for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint']) {
    const url = new URL(metadata[field]);
    if (url.origin !== issuer.origin || url.username || url.password) throw new Error('Unexpected OIDC endpoint');
  }
  oidc.enableNonRepudiationChecks(config);
  config.timeout = 8;
  return config;
}

function redirect(location, cookies = []) {
  const response = new Response(null, { status: 303, headers: { ...headers, Location: location } });
  for (const value of cookies) response.headers.append('Set-Cookie', value);
  return response;
}

const escapeAttribute = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// The shared LeftHandDev app switcher (https://lefthanddev.com/switcher/). Its "Sign out"
// fires lhd-switcher:signout; this page answers it with its own sign-out form, because
// signing out here is a same-origin POST.
const switcherScript = `document.addEventListener('lhd-switcher:signout', function (event) {
  var form = document.querySelector('form[action="/account/sign-out"]');
  if (!form) return;
  event.preventDefault();
  if (form.requestSubmit) form.requestSubmit(); else form.submit();
});
`;

function switcher(email) {
  const who = email
    ? `data-email="${escapeAttribute(email)}" data-signout=""`
    : 'data-show="apps"';
  return `<div data-lhd-switcher data-current="officecraft" ${who}></div>`;
}

function accountPage({ available, email, loginIssuer, signupUrl, failed = false }) {
  const content = email
    ? `<p>Signed in as <strong>${email.replaceAll('&', '&amp;')}</strong>.</p>
<form method="post" action="/account/sign-out"><button>Sign out</button></form>`
    : available
      ? '<form method="post" action="/account/sign-in"><button>Sign in with LeftHandDev</button></form>'
        + `<p><a href="${signupUrl}">Create a LeftHandDev account</a></p>`
      : '<p>Sign-in is unavailable right now.</p>';
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OfficeCraft account</title>
<style>
html { color-scheme: light dark; font: 16px system-ui, sans-serif }
body { margin: 0; padding: clamp(2rem, 8vw, 6rem) 1.25rem }
main { max-width: 30rem; margin: auto }
button { font: inherit; cursor: pointer; padding: .65rem 1rem; border-radius: .5rem; border: 1px solid currentColor; }
header { max-width: 30rem; margin: 0 auto 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 1rem }
header a { font-weight: 600; text-decoration: none; color: inherit }
</style></head>
<body><header><a href="/">OfficeCraft</a>${switcher(email)}</header>
<main><h1>OfficeCraft account</h1>
${failed ? '<p role="alert">Sign-in could not be completed. Use a verified LeftHandDev account and try again.</p>' : ''}
${content}
<p><a href="/">Open OfficeCraft</a></p>
</main>
<script src="/account/switcher.js" defer></script>
<script src="https://lefthanddev.com/switcher/v1.js" defer></script>
</body></html>`, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'self' https://lefthanddev.com; style-src 'unsafe-inline'; form-action 'self' ${loginIssuer.origin}; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

async function start(settings) {
  const config = await configuration(settings);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const challenge = await oidc.calculatePKCECodeChallenge(verifier);
  const login = await seal(settings.key, loginCookie, { verifier, state, nonce }, loginLifetime);
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: settings.callback, scope: 'openid email', state, nonce,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return redirect(url.href, [cookie(loginCookie, login, loginLifetime)]);
}

async function finish(request, settings, url) {
  const clearLogin = cookie(loginCookie, '', 0);
  const login = await openCookie(settings.key, request, loginCookie);
  try {
    if (!login || !url.searchParams.get('code') || url.searchParams.get('state') !== login.state) {
      throw new Error('Invalid login attempt');
    }
    const config = await configuration(settings);
    const tokens = await oidc.authorizationCodeGrant(config, url, {
      expectedState: login.state, expectedNonce: login.nonce,
      pkceCodeVerifier: login.verifier, idTokenExpected: true,
    });
    const identity = tokens.claims();
    if (!identity?.sub) throw new Error('Missing Rauthy subject');
    const profile = await oidc.fetchUserInfo(config, tokens.access_token, identity.sub);
    const email = typeof profile.email === 'string' ? profile.email.toLowerCase() : '';
    if (profile.email_verified !== true || !validEmail(email, settings)) throw new Error('Email not verified');
    const session = await seal(settings.key, sessionCookie, { sub: identity.sub, email }, sessionLifetime);
    return redirect('/account', [clearLogin, cookie(sessionCookie, session, sessionLifetime)]);
  } catch {
    return redirect('/account?error=1', [clearLogin]);
  }
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '');
  const settings = accountSettings(env, url.origin);
  const available = Boolean(settings);
  if (request.method === 'GET') {
    if (settings && url.pathname === '/account/callback') return finish(request, settings, url);
    const session = settings ? await openCookie(settings.key, request, sessionCookie) : null;
    const email = session && validEmail(session.email, settings) ? session.email : null;
    if (path === '/account/session') return Response.json({ available, email }, { headers });
    if (path === '/account/switcher.js') {
      return new Response(switcherScript, { headers: { ...headers, 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/javascript; charset=utf-8' } });
    }
    if (path === '/account') return accountPage({ available, email, loginIssuer: settings?.issuer ?? issuer, signupUrl: settings?.signupUrl, failed: url.searchParams.has('error') });
  }
  if (settings && request.method === 'POST') {
    if (request.headers.get('Origin') !== url.origin) return new Response('Open the OfficeCraft account page to continue.', { status: 403, headers });
    if (path === '/account/sign-out') return redirect('/account', [cookie(loginCookie, '', 0), cookie(sessionCookie, '', 0)]);
    if (path === '/account/sign-in') {
      try {
        return await start(settings);
      } catch {
        return redirect('/account?error=1');
      }
    }
  }
  return new Response('Not found.', { status: 404, headers });
}
