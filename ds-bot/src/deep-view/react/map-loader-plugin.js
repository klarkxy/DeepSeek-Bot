// The plugin is a classic script, so keep the map runtime in a self-hosted
// ES module. Native imports cache successful loads, including concurrent cards.
export async function loadMapLibre() {
  const route = 'api/bot/deep-view-map.js'
  let url = `/${route}`
  if (typeof document !== 'undefined') {
    try { url = new URL(route, document.baseURI).href } catch {}
  }
  const runtime = await import(url)
  return runtime.loadMapLibre()
}
