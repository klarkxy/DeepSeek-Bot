import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('Deep View flows stay readable and inactive tabs do not request the map runtime', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, executablePath }).catch(async error => {
    if (executablePath) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => {
      if (process.env.CI) throw error
      t.skip('Chromium or Chrome required')
    })
  })
  if (!browser) return
  t.after(() => browser.close())
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const { outputFiles } = await build({
    absWorkingDir: root,
    stdin: { resolveDir: root, loader: 'jsx', contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { Dialog, DIALOG_CSS } from './src/client/ui/dialog.js'
      import { DvuiRoot, WidgetView, WidgetCard, DEEP_VIEW_CSS } from './src/deep-view/react.js'
      import { checkShownView } from './src/deep-view/core.js'
      const nodes = ['Load', 'Check', 'Save', 'Finish'].map(label => ({ id: label, label, detail: label + ' details' }))
      const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id }))
      const root = createRoot(document.querySelector('main'))
      window.updateFlow = () => {
        nodes[1] = { ...nodes[1], label: 'Validate' }
        render()
      }
      function render() {
        const { view } = checkShownView('A run', { type: 'tabs', children: [
          { type: 'stack', label: 'Process', children: [{ type: 'flow', id: 'stage', nodes, edges }] },
          { type: 'stack', label: 'Places', children: [{ type: 'map', locations: [{ id: 'sh', label: 'Shanghai', coordinates: [121, 31] }] }] },
        ] })
        root.render(<DvuiRoot>
          <style>{DEEP_VIEW_CSS + DIALOG_CSS}</style>
          <WidgetView Dialog={Dialog} view={view} ask={item => { document.title = item.label }} />
        </DvuiRoot>)
      }
      render()
      const { view: chartTabs } = checkShownView('Sales', { type: 'tabs', children: [
        { type: 'stack', label: 'Overview', children: [{ type: 'text', text: 'Overview' }] },
        { type: 'stack', label: 'Sales', children: [
          { type: 'chart', kind: 'bar', categories: ['Q1', 'Q2'], series: [{ name: 'A', values: [10, 20] }] },
          { type: 'map', locations: [{ id: 'sh', label: 'Shanghai', coordinates: [121, 31] }] },
        ] },
      ] })
      createRoot(document.body.appendChild(document.createElement('aside'))).render(
        <DvuiRoot><WidgetCard view={chartTabs} title="Sales" /></DvuiRoot>)
    ` },
    bundle: true, write: false,
    plugins: [{ name: 'plugin-loader', setup(b) {
      b.onResolve({ filter: /^\.\/rich-lazy\.jsx$/ }, () => ({
        path: fileURLToPath(new URL('../../src/deep-view/react/rich-lazy-plugin.jsx', import.meta.url)),
      }))
    } }],
  })
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } })
  page.setDefaultTimeout(8000)
  let maps = 0
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/team/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' })
    if (path === '/team/api/bot/deep-view-rich.js') return route.fulfill({
      contentType: 'application/javascript', body: readFileSync(new URL('../../assets/deep-view-rich.js', import.meta.url)),
    })
    if (path === '/team/api/bot/deep-view-map.js') maps++
    return route.abort()
  })
  await page.goto('http://localhost/team/')
  await page.addScriptTag({ content: outputFiles[0].text })
  const step = page.locator('.dvui-flow-step').nth(1)
  await step.press('Enter')
  await page.getByText('Check details').waitFor()
  await page.locator('.dvui-flow-note button').click()
  assert.equal(await page.title(), 'Check')
  await page.getByRole('button', { name: 'Node graph' }).click()
  const selected = page.locator('.dvui-flow-node[aria-pressed=true]')
  assert.equal(await selected.getAttribute('data-id'), 'Check')
  assert.equal(await page.locator('.dvui-flow-link').count(), 3)
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: 'Expand' }).click()
  await page.getByRole('button', { name: 'Zoom in' }).click()
  await page.getByText('125%').waitFor()
  const dragNode = async node => {
    await node.hover()
    const box = await node.boundingBox()
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2, { steps: 4 })
  }
  await dragNode(page.getByRole('dialog').locator('.dvui-flow-node[data-id="Check"]'))
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.mouse.up()
  const position = await selected.getAttribute('transform')
  await dragNode(selected)
  await page.mouse.up()
  assert.notEqual(await selected.getAttribute('transform'), position)
  await dragNode(selected)
  await page.evaluate(() => window.updateFlow())
  const updated = page.locator('.dvui-flow-node[aria-label="Validate"]')
  await updated.waitFor()
  await page.mouse.up()
  assert.equal(await updated.getAttribute('aria-pressed'), 'true')
  const sales = page.locator('aside')
  await sales.getByRole('button', { name: 'Chart options' }).click()
  await sales.getByRole('menuitem', { name: 'Copy data' }).waitFor()
  await sales.getByRole('menuitem', { name: 'Download image' }).waitFor()
  await sales.getByRole('menuitem', { name: 'View as table' }).click()
  assert.equal(maps, 0)
  assert.equal(await sales.locator('.dvui-map-frame').count(), 0)
  await page.getByRole('tab', { name: 'Places' }).click()
  await page.locator('.dvui-map-frame[data-unavailable]').waitFor()
  assert.equal(maps, 1)
  await page.getByRole('button', { name: 'Shanghai' }).click()
  await page.locator('.dvui-map-detail button').click()
  assert.equal(await page.title(), 'Shanghai')
  await page.getByRole('tab', { name: 'Process' }).click()
  assert.equal(await selected.getAttribute('data-id'), 'Check')
  await sales.getByRole('tab', { name: 'Sales' }).click()
  await sales.locator('.dvui-chart[data-dvui-table]').waitFor()
})
