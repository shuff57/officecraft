import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { base64url, EncryptJWT, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { onRequest } from '../functions/account/[[route]].js';

const site = 'https://officecraft.lefthanddev.com';
const issuer = 'https://login.lefthanddev.com/auth/v1/';
const callback = site + '/account/callback';
const env = { LHD_CLIENT_SECRET: 'fixtureSecret', OFFICECRAFT_SESSION_KEY: Buffer.alloc(32, 7).toString('base64url') };
const call = (path, options, bindings = env) => onRequest({ request: new Request(new URL(path, site), options), env: bindings });
const post = { method: 'POST', headers: { Origin: site } };
const cookie = response => response.headers.getSetCookie().at(-1).split(';')[0];
const session = async value => (await call('/account/session', { headers: { Cookie: value } })).json();

test('the account is optional and production credentials only enable it on the app origin', async () => {
  const guest = await call('/account/session');
  assert.equal(guest.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await guest.json(), { available: true, email: null });
  assert.deepEqual(await (await call('/account/session', {}, {})).json(), { available: false, email: null });
  const preview = await call('https://officecraft-preview.pages.dev/account/session');
  assert.deepEqual(await preview.json(), { available: false, email: null });
  assert.match(await (await call('/account')).text(), /Sign in with LeftHandDev/);
  for (const action of ['sign-in', 'sign-out']) {
    assert.equal((await call('/account/' + action, {
      method: 'POST', headers: { Origin: 'https://unrelated.example' },
    })).status, 403);
  }
});

test('OIDC binds state, nonce and PKCE, verifies the account, and sets a site-only session', async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'fixture', alg: 'RS256' };
  let authorization;
  let tokenExchanges = 0;
  let userInfoReads = 0;
  let verified = true;
  let nonceValid = true;
  let identityEmail = 'fixture@lefthanddev.com';
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const request = new Request(input, options);
    switch (request.url) {
      case issuer + '.well-known/openid-configuration':
        return Response.json({
          issuer,
          authorization_endpoint: issuer + 'oidc/authorize',
          token_endpoint: issuer + 'oidc/token',
          userinfo_endpoint: issuer + 'oidc/userinfo',
          jwks_uri: issuer + 'oidc/certs',
          id_token_signing_alg_values_supported: ['RS256'],
        });
      case issuer + 'oidc/token': {
        tokenExchanges += 1;
        assert.equal(request.headers.get('Authorization'), 'Basic ' + Buffer.from('officecraft:fixtureSecret').toString('base64'));
        const body = await request.formData();
        assert.equal(body.get('redirect_uri'), callback);
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
          authorization.searchParams.get('code_challenge'));
        const token = await new SignJWT({ nonce: nonceValid ? authorization.searchParams.get('nonce') : 'incorrect' })
          .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
          .setIssuer(issuer).setSubject('fixture-user').setAudience('officecraft').setIssuedAt().setExpirationTime('5m')
          .sign(privateKey);
        return Response.json({ access_token: 'fixture-access-token', token_type: 'Bearer', id_token: token });
      }
      case issuer + 'oidc/certs':
        return Response.json({ keys: [jwk] });
      case issuer + 'oidc/userinfo':
        userInfoReads += 1;
        assert.equal(request.headers.get('Authorization'), 'Bearer fixture-access-token');
        return Response.json({ sub: 'fixture-user', email: identityEmail, email_verified: verified });
      default:
        throw new Error('Unexpected fixture route ' + request.url);
    }
  });

  async function begin(bindings = env) {
    const started = await call('/account/sign-in', post, bindings);
    assert.equal(started.status, 303);
    assert.match(started.headers.getSetCookie()[0], /^__Host-officecraft-login=.+; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=600$/);
    authorization = new URL(started.headers.get('Location'));
    assert.equal(authorization.origin + authorization.pathname, issuer + 'oidc/authorize');
    assert.equal(authorization.searchParams.get('client_id'), 'officecraft');
    assert.equal(authorization.searchParams.get('redirect_uri'), callback);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    const state = authorization.searchParams.get('state');
    const query = new URLSearchParams({ code: 'fixture-code', state, iss: issuer });
    return { query, credentials: { headers: { Cookie: cookie(started) } } };
  }
  const invalid = await begin();
  invalid.query.set('state', 'incorrect');
  const rejectedState = await call('/account/callback?' + invalid.query, invalid.credentials);
  assert.equal(rejectedState.headers.get('Location'), '/account?error=1');
  assert.equal(tokenExchanges, 0);
  assert.match(rejectedState.headers.getSetCookie()[0], /Max-Age=0$/);

  nonceValid = false;
  const badNonce = await begin();
  const rejectedNonce = await call('/account/callback?' + badNonce.query, badNonce.credentials);
  assert.equal(rejectedNonce.headers.get('Location'), '/account?error=1');
  assert.equal(userInfoReads, 0);

  nonceValid = true;
  verified = false;
  const unverified = await begin();
  const rejectedEmail = await call('/account/callback?' + unverified.query, unverified.credentials);
  assert.equal(rejectedEmail.headers.get('Location'), '/account?error=1');
  assert.equal(userInfoReads, 1);
  assert.equal(rejectedEmail.headers.getSetCookie().length, 1);

  verified = true;
  const valid = await begin();
  const complete = await call('/account/callback?' + valid.query, valid.credentials);
  assert.equal(complete.headers.get('Location'), '/account');
  const sessionCookie = cookie(complete);
  assert.match(sessionCookie, /^__Host-officecraft-session=/);
  assert.ok(!sessionCookie.includes('fixture-access-token') && !sessionCookie.includes('fixture@'));
  assert.deepEqual(await session(sessionCookie), { available: true, email: 'fixture@lefthanddev.com' });
  assert.deepEqual(await session(sessionCookie.replace('officecraft-session=', 'officecraft-session=x')),
    { available: true, email: null });
  const signedOut = await call('/account/sign-out', post);
  assert.equal(signedOut.headers.get('Location'), '/account');
  assert.ok(signedOut.headers.getSetCookie().some(value => value.startsWith('__Host-officecraft-session=;') && value.endsWith('Max-Age=0')));

  identityEmail = 'fixture&reader@example.test';
  const personal = await begin();
  const rejectedPersonal = await call('/account/callback?' + personal.query, personal.credentials);
  assert.equal(rejectedPersonal.headers.get('Location'), '/account?error=1');

  const unified = { ...env, LHD_UNIFIED_ACCOUNT_FLOW: '1' };
  const unifiedLogin = await begin(unified);
  const acceptedPersonal = await call('/account/callback?' + unifiedLogin.query, unifiedLogin.credentials, unified);
  assert.equal(acceptedPersonal.headers.get('Location'), '/account');
  const personalSession = { headers: { Cookie: cookie(acceptedPersonal) } };
  assert.deepEqual(await (await call('/account/session', personalSession, unified)).json(),
    { available: true, email: identityEmail });
  assert.match(await (await call('/account', personalSession, unified)).text(), /fixture&amp;reader@example\.test/);
});

// A session cookie sealed the way the function seals one (test data only).
async function signedIn(email, bindings = env) {
  const jwt = await new EncryptJWT({ sub: 'fixture-subject', email })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setAudience('__Host-officecraft-session')
    .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
    .encrypt(base64url.decode(bindings.OFFICECRAFT_SESSION_KEY));
  return { headers: { Cookie: `__Host-officecraft-session=${jwt}` } };
}

test('the account page carries the shared LeftHandDev app switcher', async () => {
  const guest = await call('/account');
  const csp = guest.headers.get('Content-Security-Policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self' https:\/\/lefthanddev\.com;/);
  const guestPage = await guest.text();
  assert.match(guestPage, /<div data-lhd-switcher data-current="officecraft" data-show="apps"><\/div>/);
  assert.doesNotMatch(guestPage, /data-email|data-signout/, 'signed out: the app grid only');
  assert.match(guestPage, /<script src="https:\/\/lefthanddev\.com\/switcher\/v1\.js" defer><\/script>/);
  assert.match(guestPage, /<script src="\/account\/switcher\.js" defer><\/script>/);

  const page = await (await call('/account', await signedIn('fixture@lefthanddev.com'))).text();
  assert.match(page, /<div data-lhd-switcher data-current="officecraft" data-email="fixture@lefthanddev\.com" data-signout=""><\/div>/);

  const unified = { ...env, LHD_UNIFIED_ACCOUNT_FLOW: '1' };
  const quoted = await (await call('/account', await signedIn('q"u\'o&te@example.test', unified), unified)).text();
  assert.match(quoted, /data-email="q&#34;u&#39;o&#38;te@example\.test"/, 'the email is escaped for an attribute');
  assert.doesNotMatch(quoted, /data-email="q"/);
});

test('the switcher sign-out script is served as JavaScript and uses the sign-out form', async () => {
  const response = await call('/account/switcher.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /^text\/javascript/);
  const body = await response.text();
  assert.match(body, /lhd-switcher:signout/);
  assert.match(body, /form\[action="\/account\/sign-out"\]/);
  assert.match(body, /preventDefault\(\)/);
});

