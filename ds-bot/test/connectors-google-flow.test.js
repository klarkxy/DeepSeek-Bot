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
const { CATALOG, entryOf } = await import('../src/host/connectors/catalog.js')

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

  // The refresh path re-discovers the AS, signs with the stored client, and
  // rotates nothing when the server keeps the refresh token.
  const refreshed = await internals.refreshConnector('gmail')
  assert.equal(refreshed, true, JSON.stringify(internals.statuses.get('gmail')))
  assert.equal(server.tokens.at(-1).grant, 'refresh_token')
  assert.equal(server.tokens.at(-1).clientId, CLIENT_ID)
  assert.equal(server.tokens.at(-1).secret, CLIENT_SECRET)
  assert.equal(rt.secretValue('CONNECTOR_GMAIL_TOKEN'), 'ya29.REFRESHED')
  assert.ok((await rt.diagnostics.entries()).every(row => !row.text.includes('RT-1')), 'no refresh token in diagnostics')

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
