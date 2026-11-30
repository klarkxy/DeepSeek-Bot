// The Google Workspace connector sign-in end to end, as a user meets it: Google
// offers no dynamic registration, so the row asks for the Web application client
// the user configured in Cloud Console. The catalog's consent scopes override
// whatever discovery reports (Google publishes only OIDC scopes), the authorize
// URL must carry offline access or no refresh token ever comes back, and the
// row starts read-only — a filter the user's explicit setting overrides, in
// both directions, re-mounting so the tool list follows.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const oauth = await import('../src/host/connectors/oauth.js')
const { CATALOG, entryOf, keySecretOf } = await import('../src/host/connectors/catalog.js')

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const CLIENT_ID = 'test-client.apps.googleusercontent.com'
const CLIENT_SECRET = 'google-client-secret'
const CODE = 'google-auth-code'
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// An accounts.google.com-shaped server. No protected-resource metadata on the
// MCP endpoint, no registration endpoint anywhere: only the OIDC document,
// the token endpoint and the userinfo endpoint answer.
const googleServer = () => {
  const tokens = []
  const oidc = {
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['openid', 'email', 'profile'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
  }
  const answer = async request => {
    const form = new URLSearchParams(await request.text())
    const basic = request.headers.get('authorization') ?? ''
    let clientId = form.get('client_id')
    let secret = form.get('client_secret')
    if (basic.toLowerCase().startsWith('basic ')) {
      const [id, pass] = Buffer.from(basic.slice(6), 'base64').toString().split(':')
      clientId = clientId ?? id
      secret = secret ?? (pass === '' ? undefined : pass)
    }
    tokens.push({ clientId, secret, grant: form.get('grant_type'), scope: form.get('scope') })
    if (clientId !== CLIENT_ID || secret !== CLIENT_SECRET) return json({ error: 'invalid_client' }, 401)
    if (form.get('grant_type') === 'refresh_token') {
      if (form.get('refresh_token') !== 'RT-1') return json({ error: 'invalid_grant' }, 400)
      return json({ access_token: 'ya29.REFRESHED', token_type: 'Bearer', expires_in: 3600 })
    }
    if (form.get('code') !== CODE) return json({ error: 'invalid_grant' }, 400)
    return json({ access_token: 'ya29.FIRST', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT-1' })
  }
  const fetch = async (url, init = {}) => {
    url = String(url?.url ?? url)
    if (url === 'https://gmailmcp.googleapis.com/mcp/v1self') return new Response('', { status: 401 })
    if (url.includes('oauth-protected-resource') || url.includes('oauth-authorization-server')) return new Response('not found', { status: 404 })
    if (url === 'https://accounts.google.com/.well-known/openid-configuration') return json(oidc)
    if (url === 'https://oauth2.googleapis.com/token') return answer(new Request(url, init))
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return json({ email: 'person@example.com' })
    return new Response('not found', { status: 404 })
  }
  return { fetch, tokens }
}

const within = async (check, timeout = 5000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

const setup = async (t, extra = {}) => {
  const server = googleServer()
  const real = globalThis.fetch
  // 127.0.0.1 is the loopback the browser actually answers on: leave it alone.
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = (url, init) => local(url) ? real(url, init) : server.fetch(url, init)
  t.after(() => { globalThis.fetch = real })
  const home = mkdtempSync(join(tmpdir(), 'dsb-google-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  const ctx = fakeContext()
  const plugin = { name: 'mcp-client', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const mounts = []
  ctx.plugin = (given, config) => {
    const mount = { config, disposed: false }
    mounts.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).connectors?.gmail ?? {}
  const stateText = () => readFileSync(join(home, 'state.json'), 'utf8')
  return { rt, internals: rt.connectorsInternals, server, mounts, saved, stateText }
}

test('the Workspace catalog entries point at the official endpoints, scopes and read-only default', () => {
  const expected = {
    gmail: 'https://gmailmcp.googleapis.com/mcp/v1self',
    gdrive: 'https://drivemcp.googleapis.com/mcp/v1self',
    gdocs: 'https://docsmcp.googleapis.com/mcp/v1self',
    gsheets: 'https://sheetsmcp.googleapis.com/mcp/v1self',
    gslides: 'https://slidesmcp.googleapis.com/mcp/v1self',
    gcalendar: 'https://calendarmcp.googleapis.com/mcp/v1self',
    gchat: 'https://chatmcp.googleapis.com/mcp/v1self',
    gtasks: 'https://tasksmcp.googleapis.com/mcp/v1self',
    gpeople: 'https://people.googleapis.com/mcp/v1',
  }
  for (const [id, url] of Object.entries(expected)) {
    const entry = entryOf(id)
    assert.ok(entry, `${id} is in the catalog`)
    assert.equal(entry.remote.url, url)
    assert.equal(entry.auth.kind, 'oauth')
    assert.equal(entry.auth.offline, true)
    assert.equal(entry.auth.authorizationServer, 'https://accounts.google.com')
    assert.deepEqual(entry.auth.clientSetup, { kind: 'google', appUrl: 'https://console.cloud.google.com/auth/clients' })
    assert.equal(entry.readOnlyDefault, true)
    assert.ok(entry.auth.scopes.includes('offline_access'))
    assert.ok(entry.auth.scopes.includes('openid'))
    assert.ok(entry.auth.scopes.includes('https://www.googleapis.com/auth/userinfo.email'))
  }
  assert.deepEqual(entryOf('gmail').auth.scopes.filter(s => s.includes('gmail.')), [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.settings.basic',
  ])
  assert.deepEqual(entryOf('gpeople').auth.scopes.filter(s => !['openid', 'offline_access'].includes(s)), [
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/directory.readonly',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/contacts.readonly',
  ])
  // The key-authenticated Google services and GitLab's DCR entry.
  for (const id of ['developer-knowledge', 'maps-experience']) {
    assert.equal(entryOf(id).auth.kind, 'key')
    assert.equal(entryOf(id).auth.header, 'X-Goog-Api-Key')
  }
  assert.equal(entryOf('developer-knowledge').remote.url, 'https://developerknowledge.googleapis.com/mcp')
  assert.equal(entryOf('maps-experience').remote.url, 'https://mapstools.googleapis.com/mcp')
  const gitlab = entryOf('gitlab')
  assert.equal(gitlab.remote.url, 'https://gitlab.com/api/v4/mcp')
  assert.equal(gitlab.auth.kind, 'oauth')
  assert.equal(gitlab.auth.clientSetup, undefined, 'GitLab registers the client itself: no manual form')
  // No id shadowing: the mailbox keeps its own id, and the connector names
  // Gmail MCP apart from it.
  assert.equal(entryOf('gmail').name, 'Gmail MCP')
  assert.equal(CATALOG.filter(entry => entry.id === 'mail').length, 1)
  // Categories stay within the existing chips; nothing new is invented for these rows.
  const existing = new Set(['dev', 'docs', 'work', 'design', 'data', 'commerce', 'search'])
  for (const id of [...Object.keys(expected), 'developer-knowledge', 'maps-experience', 'gitlab']) {
    assert.ok(existing.has(entryOf(id).category), `${id} uses an existing category, got ${entryOf(id).category}`)
  }
  assert.equal(entryOf('gitlab').auth.scopes.join(' '), 'mcp', 'GitLab declares its one scope explicitly')
  // The Workspace rows are the only read-only defaults in the catalog.
  assert.deepEqual(CATALOG.filter(entry => entry.readOnlyDefault === true).map(entry => entry.id).sort(),
    ['gcalendar', 'gchat', 'gdocs', 'gdrive', 'gmail', 'gpeople', 'gslides', 'gsheets', 'gtasks'].sort())
})

test('discovery falls back to the catalog authorization server when the MCP server publishes nothing', async () => {
  const request = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://gmailmcp.googleapis.com/mcp/v1self') return new Response('', { status: 401 })
    if (url.includes('oauth-protected-resource') || url.includes('oauth-authorization-server')) return new Response('not found', { status: 404 })
    if (url === 'https://accounts.google.com/.well-known/openid-configuration') {
      return json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        response_types_supported: ['code'],
      })
    }
    throw new Error(`unfaked ${url}`)
  }
  // Without the override, probing would treat the MCP origin itself as the issuer.
  const plain = await oauth.discover('https://gmailmcp.googleapis.com/mcp/v1self', { fetch: request })
  assert.equal(plain.authorizationServerUrl, 'https://gmailmcp.googleapis.com')
  assert.equal(plain.metadata, undefined, 'the MCP origin publishes no AS metadata')
  const found = await oauth.discover('https://gmailmcp.googleapis.com/mcp/v1self', { fetch: request, authorizationServer: 'https://accounts.google.com' })
  assert.equal(found.authorizationServerUrl, 'https://accounts.google.com')
  assert.equal(found.metadata.issuer, 'https://accounts.google.com')
  // A protected-resource document still wins over the catalog fallback.
  const withPrm = await oauth.discover('https://gmailmcp.googleapis.com/mcp/v1self', {
    authorizationServer: 'https://accounts.google.com',
    fetch: async (url) => {
      url = String(url?.url ?? url)
      if (url.includes('oauth-protected-resource')) return json({ resource: 'https://gmailmcp.googleapis.com/mcp/v1self', authorization_servers: ['https://prm-wins.test'] })
      if (url === 'https://prm-wins.test/.well-known/oauth-authorization-server') {
        return json({ issuer: 'https://prm-wins.test', authorization_endpoint: 'https://prm-wins.test/auth', token_endpoint: 'https://prm-wins.test/token', response_types_supported: ['code'] })
      }
      return request(url)
    },
  })
  assert.equal(withPrm.authorizationServerUrl, 'https://prm-wins.test')
})

test('a hand-typed Google client gets offline access, the catalog scopes, and refresh works after a restart', async (t) => {
  const { rt, internals, server, mounts, saved, stateText } = await setup(t)

  // Google publishes no registration: the row asks for the user's own client.
  const first = await rt.connectorEndpoint('connector-connect', { id: 'gmail' })
  assert.equal(internals.statuses.get('gmail').state, 'needs-client')
  assert.equal(first.connectors.find(row => row.id === 'gmail').state, 'needs-client', 'the card contract: Connect answers needs-client')
  const form = internals.pendings.get('gmail')
  assert.match(form.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.equal(saved().oauth.authorizationServerUrl, 'https://accounts.google.com')
  // The catalog scopes won over the OIDC document's openid/email/profile.
  assert.match(saved().oauth.scope, /gmail\.readonly/)
  assert.match(saved().oauth.scope, /offline_access/)
  assert.doesNotMatch(saved().oauth.scope, /(^|\s)profile(\s|$)/, 'the OIDC discovery scopes are not what gets requested')

  await rt.connectorEndpoint('connector-client', { id: 'gmail', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
  const pending = internals.pendings.get('gmail')
  assert.equal(pending.kind, 'browser')
  const url = new URL(pending.row.url)
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('access_type'), 'offline', 'offline access is the only way a refresh token exists')
  assert.equal(url.searchParams.get('prompt'), 'consent', 'the SDK adds prompt=consent for the offline_access scope')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('resource'), 'https://gmailmcp.googleapis.com/mcp/v1self')
  const scopes = (url.searchParams.get('scope') ?? '').split(' ')
  for (const wanted of ['openid', 'offline_access', 'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.settings.basic']) {
    assert.ok(scopes.includes(wanted), `the authorize URL asks for ${wanted}`)
  }

  // The browser comes back on the loopback address the authorize URL named.
  const back = new URL(pending.redirectUri)
  back.searchParams.set('code', CODE)
  back.searchParams.set('state', pending.expectedState)
  assert.equal((await fetch(back)).status, 200)
  assert.ok(await within(() => Number.isFinite(saved().connectedAt)), 'sign-in persisted the tokens and connection state')

  // The token request signed with the client secret; the refresh token is stored
  // in secrets, never in state or diagnostics.
  assert.equal(server.tokens.length, 1)
  assert.equal(server.tokens[0].clientId, CLIENT_ID)
  assert.equal(server.tokens[0].secret, CLIENT_SECRET)
  assert.equal(server.tokens[0].grant, 'authorization_code')
  assert.equal(rt.secretValue('CONNECTOR_GMAIL_TOKEN'), 'ya29.FIRST')
  assert.equal(rt.secretValue('CONNECTOR_GMAIL_REFRESH'), 'RT-1')
  assert.equal(rt.secretValue('CONNECTOR_GMAIL_CLIENT_SECRET'), CLIENT_SECRET)
  assert.equal(stateText().includes('RT-1'), false, 'no refresh token in state.json')
  assert.equal(stateText().includes('google-client-secret'), false, 'no client secret in state.json')
  // whoami read the account email through the userinfo endpoint.
  assert.equal(saved().account, 'person@example.com')
  assert.equal(saved().client?.via, 'manual')
  assert.equal(saved().client?.clientId, CLIENT_ID)

  // The fresh mount of a Google Workspace row is read-only by default.
  assert.ok(await within(() => mounts.some(m => m.config.serverName === 'gmail' && !m.disposed)), 'the connector mounts after sign-in')
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === 'gmail')
  assert.equal(row.readOnly, true, 'the row reports the catalog default before the user touches the switch')
  assert.equal(saved().readOnly, undefined, 'the default is not written as a user setting')

  // Switching the filter off and on re-mounts both ways so the tool list follows.
  const before = mounts.filter(m => m.config.serverName === 'gmail').length
  const off = await rt.connectorEndpoint('connector-set', { id: 'gmail', readOnly: false })
  assert.equal(off.connectors.find(entry => entry.id === 'gmail').readOnly, false)
  assert.ok(mounts.filter(m => m.config.serverName === 'gmail').length > before, 'turning the filter off re-mounts')
  const afterOff = mounts.filter(m => m.config.serverName === 'gmail').length
  const on = await rt.connectorEndpoint('connector-set', { id: 'gmail', readOnly: true })
  assert.equal(on.connectors.find(entry => entry.id === 'gmail').readOnly, true)
  assert.ok(mounts.filter(m => m.config.serverName === 'gmail').length > afterOff, 'turning the filter back on re-mounts again')
  assert.equal(saved().readOnly, true, 'the explicit setting is what the state keeps')
})

test('after a restart the refresh hook reuses the stored client and scope, and invalid_grant asks to sign in again', async (t) => {
  // A fresh runtime on the state a finished sign-in left behind: nothing about
  // the first session is reused, only what state.json and the secrets carry.
  const server = googleServer()
  const real = globalThis.fetch
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = (url, init) => local(url) ? real(url, init) : server.fetch(url, init)
  t.after(() => { globalThis.fetch = real })
  const home = mkdtempSync(join(tmpdir(), 'dsb-google-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    connectors: {
      gmail: {
        connectedAt: 1, account: 'person@example.com',
        oauth: { authorizationServerUrl: 'https://accounts.google.com', resource: 'https://gmailmcp.googleapis.com/mcp/v1self', scope: 'openid offline_access https://www.googleapis.com/auth/gmail.readonly' },
        client: { via: 'manual', clientId: CLIENT_ID },
      },
    },
  }))
  const ctx = fakeContext()
  const plugin = { name: 'mcp-client', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const mounts = []
  ctx.plugin = (given, config) => {
    const mount = { config, disposed: false }
    mounts.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_GMAIL_TOKEN', value: 'ya29.EXPIRED', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_GMAIL_REFRESH', value: 'RT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_GMAIL_CLIENT_SECRET', value: CLIENT_SECRET, scope: [] })
  const internals = rt.connectorsInternals
  assert.ok(await within(() => mounts.some(m => m.config.serverName === 'gmail' && !m.disposed)), 'the restarted connector mounts')

  // A fresh runtime re-discovers the AS and refreshes with the manual client it
  // stored at sign-in — the same hook the gateway calls when a mounted call
  // answers 401.
  assert.ok(await internals.refreshConnector('gmail'), 'the refresh after the restart succeeds')
  const refreshed = server.tokens.at(-1)
  assert.equal(refreshed.grant, 'refresh_token')
  assert.equal(refreshed.clientId, CLIENT_ID)
  assert.equal(refreshed.secret, CLIENT_SECRET)
  assert.equal(refreshed.scope, 'openid offline_access https://www.googleapis.com/auth/gmail.readonly')
  assert.equal(rt.secretValue('CONNECTOR_GMAIL_TOKEN'), 'ya29.REFRESHED')
  assert.equal(server.tokens.filter(tk => tk.grant === 'refresh_token').length, 1)
  assert.ok((await rt.diagnostics.entries()).every(row => !row.text.includes('RT-1')), 'no refresh token in diagnostics')

  // The user revoked the grant: the next refresh turns the row into sign-in-again.
  await rt.secretEndpoint('secret-delete', { name: 'CONNECTOR_GMAIL_REFRESH' })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_GMAIL_REFRESH', value: 'RT-REVOKED', scope: [] })
  assert.equal(await internals.refreshConnector('gmail'), false)
  assert.equal(internals.statuses.get('gmail').state, 'needs-sign-in')
  assert.equal(internals.statuses.get('gmail').error, 'Sign in again')
  assert.ok((await rt.diagnostics.entries()).some(row => /connector gmail token refresh failed.*invalid_grant/.test(row.text)))
  assert.ok((await rt.diagnostics.entries()).every(row => !row.text.includes('RT-REVOKED')), 'a revoked token never reaches the diagnostics either')
})

test('an explicit readOnly false survives a restart, and other connectors do not re-mount on their own switch', async (t) => {
  // The user turned the filter off before the restart; state.json carries it.
  const home = mkdtempSync(join(tmpdir(), 'dsb-google-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    connectors: {
      gmail: { readOnly: false, connectedAt: 1, oauth: { authorizationServerUrl: 'https://accounts.google.com', scope: 'openid offline_access' }, client: { via: 'manual', clientId: CLIENT_ID } },
      huggingface: { connectedAt: 1 },
    },
  }))
  const ctx = fakeContext()
  const plugin = { name: 'mcp-client', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const mounts = []
  ctx.plugin = (given, config) => {
    const mount = { config, disposed: false }
    mounts.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_GMAIL_TOKEN', value: 'ya29.KEPT', scope: [] })
  await rt.connectorEndpoint('connector-connect', { id: 'huggingface' })
  assert.ok(await within(() => mounts.some(m => m.config.serverName === 'huggingface')), 'the no-sign-in row mounts')

  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === 'gmail')
  assert.equal(row.readOnly, false, 'the explicit false overrides the catalog default across a restart')

  // Toggling a row without a catalog default re-mounts it (the tool list still
  // has to follow), but only that row.
  const gmailCount = mounts.filter(m => m.config.serverName === 'gmail').length
  const hfCount = mounts.filter(m => m.config.serverName === 'huggingface').length
  await rt.connectorEndpoint('connector-set', { id: 'huggingface', readOnly: true })
  assert.ok(mounts.filter(m => m.config.serverName === 'huggingface').length > hfCount, 'the toggled row re-mounts')
  assert.equal(mounts.filter(m => m.config.serverName === 'gmail').length, gmailCount, 'other connectors are untouched')
})

test('the catalog scopes still win when the protected-resource metadata advertises a broader set', async (t) => {
  // The PRM layer of a Workspace server can advertise platform-wide scopes; the
  // consent screen must show only what the catalog names, or the user grants
  // cloud-platform access they never asked for.
  const { rt, internals, saved } = await setup(t)
  const base = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const href = String(url?.url ?? url)
    if (href.includes('oauth-protected-resource')) {
      return json({ resource: 'https://gmailmcp.googleapis.com/mcp/v1self', authorization_servers: ['https://accounts.google.com'], scopes_supported: ['https://www.googleapis.com/auth/cloud-platform'] })
    }
    return base(url, init)
  }
  await rt.connectorEndpoint('connector-connect', { id: 'gmail' })
  assert.equal(internals.statuses.get('gmail').state, 'needs-client', 'discovery with a PRM still ends at the client form')
  assert.match(saved().oauth.scope, /gmail\.readonly/, 'the catalog scope list is what gets saved')
  assert.doesNotMatch(saved().oauth.scope, /cloud-platform/, 'the advertised broader scope never enters the saved effective set')
  assert.match(saved().oauth.scope, /offline_access/)
  assert.equal(saved().oauth.resource, 'https://gmailmcp.googleapis.com/mcp/v1self', 'the PRM resource id is the one recorded')
  await rt.connectorEndpoint('connector-cancel', { id: 'gmail' })
})

test('the key-authenticated Google rows inject X-Goog-Api-Key as a header, never a query parameter', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-google-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const plugin = { name: 'mcp-client', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const mounts = []
  ctx.plugin = (given, config) => {
    const mount = { config, disposed: false }
    mounts.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  for (const [id, key] of [['developer-knowledge', 'devknowledge-key'], ['maps-experience', 'maps-key']]) {
    await rt.connectorEndpoint('connector-connect', { id, key })
    assert.equal(rt.secretValue(keySecretOf(id)), key, `${id} stores its key in secrets`)
    const upstream = rt.connectorsInternals.upstreamOf(id)
    assert.equal(upstream.headers['X-Goog-Api-Key'], key, `${id} sends the key in the header`)
    assert.equal(new URL(upstream.url).search, '', `${id} does not leak the key into the address`)
    const row = (await rt.connectorsView()).connectors.find(entry => entry.id === id)
    assert.equal(row.readOnly, false, `${id} is a read service: no read-only default`)
    assert.ok(await within(() => mounts.some(m => m.config.serverName === id)), `${id} mounts`)
  }

  // The query-key row that predates them keeps its own shape.
  await rt.connectorEndpoint('connector-connect', { id: 'amap', key: 'amap-key' })
  const amap = rt.connectorsInternals.upstreamOf('amap')
  assert.equal(new URL(amap.url).searchParams.get('key'), 'amap-key', 'amap still carries its key in the query')
  assert.equal(amap.headers['X-Goog-Api-Key'], undefined)
})

// A gitlab.com-shaped server: dynamic registration publishes an mcp-scoped
// client, and the token endpoint answers the code exchange and the refresh.
const gitlabServer = () => {
  const registrations = []
  const tokens = []
  const AS_URL = 'https://gitlab.com'
  const metadata = {
    issuer: AS_URL,
    authorization_endpoint: `${AS_URL}/oauth/authorize`,
    token_endpoint: `${AS_URL}/oauth/token`,
    registration_endpoint: `${AS_URL}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
  }
  const answer = async request => {
    const form = new URLSearchParams(await request.text())
    tokens.push({ clientId: form.get('client_id'), secret: form.get('client_secret'), grant: form.get('grant_type'), scope: form.get('scope') })
    if (form.get('grant_type') === 'refresh_token') {
      if (form.get('refresh_token') !== 'GL-RT-1') return json({ error: 'invalid_grant' }, 400)
      return json({ access_token: 'glat-SECOND', token_type: 'Bearer', expires_in: 3600 })
    }
    if (form.get('code') !== 'gitlab-auth-code') return json({ error: 'invalid_grant' }, 400)
    return json({ access_token: 'glat-FIRST', token_type: 'Bearer', expires_in: 3600, refresh_token: 'GL-RT-1' })
  }
  const fetch = async (url, init = {}) => {
    url = String(url?.url ?? url)
    if (url === 'https://gitlab.com/api/v4/mcp') {
      return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://gitlab.com/.well-known/oauth-protected-resource"' } })
    }
    if (url.includes('oauth-protected-resource')) {
      // Even if the resource metadata one day advertises more, the catalog's mcp scope wins.
      return json({ resource: 'https://gitlab.com/api/v4/mcp', authorization_servers: [AS_URL], scopes_supported: ['mcp', 'api'] })
    }
    if (url.includes('oauth-authorization-server')) return json(metadata)
    if (url === `${AS_URL}/oauth/register`) {
      registrations.push(JSON.parse(String(init?.body ?? '{}')))
      return json({ client_id: 'dcr-gitlab-client', client_secret_expires_at: 0, redirect_uris: registrations.at(-1).redirect_uris }, 201)
    }
    if (url === `${AS_URL}/oauth/token`) return answer(new Request(url, init))
    return new Response('not found', { status: 404 })
  }
  return { fetch, registrations, tokens }
}

test('GitLab registers its own client through DCR, signs in with the mcp scope, and refreshes with it', async (t) => {
  const server = gitlabServer()
  const real = globalThis.fetch
  // 127.0.0.1 is the loopback the browser actually answers on: leave it alone.
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = (url, init) => local(url) ? real(url, init) : server.fetch(url, init)
  t.after(() => { globalThis.fetch = real })
  const home = mkdtempSync(join(tmpdir(), 'dsb-gitlab-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const plugin = { name: 'mcp-client', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const mounts = []
  ctx.plugin = (given, config) => {
    const mount = { config, disposed: false }
    mounts.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).connectors?.gitlab ?? {}

  // Dynamic registration runs inside Connect: the row never asks for a client.
  await rt.connectorEndpoint('connector-connect', { id: 'gitlab' })
  assert.equal(rt.connectorsInternals.statuses.get('gitlab')?.state === 'needs-client', false, 'no manual client form for a DCR service')
  const pending = rt.connectorsInternals.pendings.get('gitlab')
  assert.equal(pending.kind, 'browser')
  assert.equal(server.registrations.length, 1)
  const registration = server.registrations[0]
  assert.deepEqual(registration.redirect_uris, [pending.redirectUri], 'the registered redirect is the exact loopback address')
  assert.equal(registration.scope, 'mcp', 'DCR asks for the one scope GitLab accepts')
  assert.equal(registration.token_endpoint_auth_method, 'none', 'the dynamic client is public')
  const url = new URL(pending.row.url)
  assert.equal(url.searchParams.get('scope'), 'mcp', 'the authorize request carries the catalog scope, not the broader advertised list')
  assert.equal(url.searchParams.get('access_type'), null, 'offline access is a Google-only ask')
  assert.equal(saved().oauth.scope, 'mcp', 'the effective scope is what gets saved for the refresh')

  // The browser comes back; the token exchange is a public-client request.
  const back = new URL(pending.redirectUri)
  back.searchParams.set('code', 'gitlab-auth-code')
  back.searchParams.set('state', pending.expectedState)
  assert.equal((await fetch(back)).status, 200)
  assert.ok(await within(() => Number.isFinite(saved().connectedAt)), 'sign-in persisted the tokens and connection state')
  assert.equal(server.tokens[0].grant, 'authorization_code')
  assert.equal(server.tokens[0].clientId, 'dcr-gitlab-client')
  assert.equal(server.tokens[0].secret, null, 'a public client sends no secret')
  assert.equal(rt.secretValue('CONNECTOR_GITLAB_TOKEN'), 'glat-FIRST')
  assert.equal(rt.secretValue('CONNECTOR_GITLAB_REFRESH'), 'GL-RT-1')
  assert.equal(saved().client?.via, 'dcr')
  assert.equal(saved().client?.clientId, 'dcr-gitlab-client')

  // The refresh reuses the registered client, signs nothing, and passes the
  // saved mcp scope; the row itself never defaults to read-only.
  const refreshed = await rt.connectorsInternals.refreshConnector('gitlab')
  assert.equal(refreshed, true, JSON.stringify(rt.connectorsInternals.statuses.get('gitlab')))
  assert.equal(server.tokens.at(-1).grant, 'refresh_token')
  assert.equal(server.tokens.at(-1).clientId, 'dcr-gitlab-client')
  assert.equal(server.tokens.at(-1).secret, null)
  assert.equal(server.tokens.at(-1).scope, 'mcp', 'the refresh asks within the saved scope')
  assert.equal(rt.secretValue('CONNECTOR_GITLAB_TOKEN'), 'glat-SECOND')
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === 'gitlab')
  assert.equal(row.readOnly, false, 'GitLab is not a read-only-default row')
})
