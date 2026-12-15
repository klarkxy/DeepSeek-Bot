// Bridges UI plugin slot registrations (`settings.section`, `settings.section.icon`,
// `settings.general.item`, `settings.action`) into `SettingsDialog`'s `dsh` prop, and
// registers the built-in Engine settings pages and Language control through the plugin runtime.
import { Suspense, createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { PAGE_LOADING } from '../../../ds-bot/src/client/motion.js'
import { LANGUAGE_OPTIONS, getAppLocale } from './locale.js'
import { pluginRuntime, usePlugins } from './plugin-runtime.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
export { createRetryableLazy }
import {
  PLUGINS_BUNDLE_CONFIG_SLOT,
  SETTINGS_GENERAL_ITEM_SLOT,
  SETTINGS_SECTION_ICON_SLOT,
  SETTINGS_SECTION_SLOT,
  SlotComponent,
  SlotErrorBoundary,
  slots as defaultSlots,
  settingsChildAnchor,
  useSlotEntries,
} from './slots.js'

export { SETTINGS_SECTION_ICON_SLOT }
export const SETTINGS_ACTION_SLOT = 'settings.action'

const ENGINE_SETTINGS_CHUNK_RE = /\/engine-settings(?:-[^/?#]+)?\.js(?:$|[?#])/i
const defaultLoadEngineSettings = createChunkLoader(
  () => import('./engine-settings.js'),
  ENGINE_SETTINGS_CHUNK_RE,
)
const LazySelectMenu = createRetryableLazy(
  createChunkLoader(
    () => import('../../../ds-bot/src/client/select-menu.js'),
    /\/select-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.SelectMenu,
)

const LazyFallback = () => h('div', { className: 'dsb-engine-loading', role: 'status', [PAGE_LOADING]: '' }, t('Loading…'))

function renderSlotComponent(entry, props, slotName, isLazy = true, registry = defaultSlots) {
  const Component = entry.component
  const needsAdapter = Boolean(entry.inject || entry.locale || entry.store || entry.children)
  const isExternalSection = slotName.startsWith(`${SETTINGS_SECTION_SLOT}:`) && entry.pluginId !== 'ds-bot.engine-settings'
  const inner = needsAdapter
    ? h(SlotComponent, { entry, owner: props, registry, settingsSection: isExternalSection })
    : h(Component, props)
  const child = isExternalSection
    ? h(PluginSettingsSurface, { anchor: props.subTarget }, inner)
    : inner
  return h(SlotErrorBoundary, {
    slotName,
    resetKey: slotName,
    pluginId: entry.pluginId,
    runtime: entry.runtime,
    onRetry: () => {
      Component?.reset?.()
      entry.onRetry?.()
    },
  }, isLazy ? h(Suspense, { fallback: h(LazyFallback) }, child) : child)
}

function PluginSettingsSurface({ anchor, children }) {
  const surface = useRef(null)
  useEffect(() => {
    if (typeof anchor !== 'string' || !anchor.startsWith('dsh-row-')) return
    const target = [...(surface.current?.querySelectorAll('[data-dsh-settings-anchor]') ?? [])]
      .find(node => node.dataset.dshSettingsAnchor === anchor)
    target?.scrollIntoView?.({ block: 'nearest' })
    target?.focus?.({ preventScroll: true })
  }, [anchor, children])
  return h('div', { ref: surface, className: 'dsb-dsh-plugin-surface' }, children)
}

export function createExtensionSettingsDirectory({ registry, sectionEntries, itemEntries, bundleEntries, plugins, readOnly }) {
  const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))
  const records = new Map()

  const add = (entry, name, kind, destination, parentLabel) => {
    const owner = byId.get(entry.pluginId)
    if (!owner || owner.id === 'ds-bot.engine-settings' || typeof entry.id !== 'string' || !entry.id) return
    // A keyed bundle seat belongs only to its package, never a matching prefix
    // or label declared by some other installed package.
    if (kind === 'bundle' && entry.key !== (owner.packageName ?? owner.id)) return
    const id = JSON.stringify([kind, owner.id, destination?.page ?? null, name, entry.id])
    if (records.has(id)) return
    const descriptor = Object.freeze({
      id,
      kind,
      label: sectionLabel(entry),
      pluginId: owner.id,
      packageName: owner.packageName,
      ...(parentLabel ? { parentLabel } : {}),
      ...(destination ? { destination: Object.freeze(destination) } : {}),
    })
    records.set(id, { descriptor, entry, name })
  }

  if (!readOnly) {
    for (const section of sectionEntries) {
      add(section, SETTINGS_SECTION_SLOT, 'section', { page: section.id })
      for (const childName of Object.keys(section.children ?? {})) {
        for (const child of registry.list(childName)) {
          const anchor = settingsChildAnchor(section, childName, child)
          add(child, childName, 'section', { page: section.id, id: anchor, anchor }, sectionLabel(section))
        }
      }
    }
    const seenItems = new Set()
    for (const item of itemEntries) {
      if (seenItems.has(item.id)) continue
      seenItems.add(item.id)
      // The active first entry is what General/Appearance actually displays.
      // Some contributions intentionally override native rows with a null view.
      if (item.id === 'font-size' && sectionEntries.some(section => section.id === 'font' && section.pluginId === item.pluginId)) continue
      const page = ['appearance', 'font-size'].includes(item.id) ? 'appearance' : 'general'
      const destination = item.id === 'session-log-deepseek' ? { page: 'privacy' } : { page, id: item.id, anchor: item.id }
      add(item, SETTINGS_GENERAL_ITEM_SLOT, 'general', destination)
    }
    for (const bundle of bundleEntries) add(bundle, PLUGINS_BUNDLE_CONFIG_SLOT, 'bundle')
  }

  const settingsDirectory = Object.freeze([...records.values()].map(record => record.descriptor))
  return {
    settingsDirectory,
    extensionSettings(plugin) {
      // Engine bundle records identify their package by name; Window
      // plugin records carry runtime id and packageName separately.
      const { id, packageName = id ? undefined : plugin?.name } = plugin ?? {}
      const owned = settingsDirectory.filter(entry => (id && entry.pluginId === id)
        || (packageName && entry.packageName === packageName)
        || (id && entry.packageName === id))
      const shortcutPackage = '@klarkxy/dsh-shortcuts'
      if (!readOnly && owned.length === 0 && (packageName === shortcutPackage || id === shortcutPackage)) {
        return [{
          id: 'ds-bot.native-shortcuts',
          kind: 'section',
          label: t('DS Bot Shortcuts (native fallback)'),
          destination: { page: 'shortcuts' },
        }]
      }
      return owned
    },
    renderExtensionSetting(descriptor, props = {}) {
      const record = records.get(descriptor?.id)
      if (readOnly || props.readOnly || !record || record.descriptor !== descriptor || descriptor.destination
        || record.descriptor.kind !== 'bundle'
        || !registry.list(record.name).includes(record.entry)) return null
      return h('div', { className: 'dsb-dsh-plugin-surface' }, renderSlotComponent(
        record.entry, props, `${record.name}:${record.entry.id}`, record.entry.meta?.sync !== true, registry))
    },
  }
}

function sectionLabel(entry) {
  if (entry.meta?.labelKey) return t(entry.meta.labelKey)
  const label = entry.meta?.label ?? entry.options?.label
  try {
    return String((typeof label === 'function' ? label() : label) ?? entry.id)
  } catch {
    return entry.id
  }
}

/**
 * Synchronous Language switcher rendered inside `Settings → General → Basics`.
 */
export function LanguageGeneralItem({ SelectMenu } = {}) {
  const service = getAppLocale()
  const [preference, setPreference] = useState(() => service?.getLocale?.().preference ?? 'auto')
  useEffect(() => {
    if (!service?.subscribe) return undefined
    setPreference(service.getLocale().preference)
    return service.subscribe(next => setPreference(next.preference))
  }, [service])
  if (!service) return null
  const menuProps = {
    'aria-label': t('Language'),
    value: preference,
    options: LANGUAGE_OPTIONS.map(([id, nativeLabel]) => ({ value: id, label: nativeLabel ?? t('System default') })),
    onChange: next => { service.setLocale(next) },
  }
  return h('div', { className: 'bt-set-row' },
    h('div', { className: 'bt-set-copy' }, h('span', null, t('Language'))),
    h('div', { className: 'bt-set-control' },
      SelectMenu ? h(SelectMenu, menuProps) : h(Suspense, { fallback: null }, h(LazySelectMenu, menuProps))))
}

function isLoopbackPage() {
  if (globalThis.dsBotApp) return true
  const host = globalThis.location?.hostname
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

let documentSupportCache = null

/**
 * Header action inside `SettingsDialog` (`settings.action::open-document`) that opens
 * the profile's local DSH configuration file in the system editor on loopback pages.
 */
export function OpenDocumentAction({ readOnly = false }) {
  const loopback = isLoopbackPage()
  const [status, setStatus] = useState(() => (!loopback || readOnly ? 'unavailable' : (documentSupportCache ?? 'loading')))
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!loopback || readOnly) {
      setStatus('unavailable')
      return
    }
    if (documentSupportCache === 'ready') {
      setStatus('ready')
      return
    }
    let cancelled = false
    void call('engine-settings-list').then((res) => {
      if (cancelled || !mounted.current) return
      const ready = Boolean(res?.available && res?.writable && typeof res?.documentPath === 'string' && res.documentPath.trim() !== '')
      const next = ready ? 'ready' : 'unavailable'
      documentSupportCache = next
      setStatus(next)
    }, () => {
      if (!cancelled && mounted.current) setStatus('unavailable')
    })
    return () => { cancelled = true }
  }, [loopback, readOnly])

  if (status !== 'ready' || readOnly) return null

  const openDocument = async () => {
    if (opening) return
    setOpening(true)
    setError(false)
    try {
      await call('engine-settings-open-file')
    } catch {
      if (mounted.current) setError(true)
    } finally {
      if (mounted.current) setOpening(false)
    }
  }

  return h('div', { className: 'bt-doc-action' },
    error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, t('Could not open the settings file')) : null,
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: opening, onClick: () => { void openDocument() } }, t('Open settings file')))
}

/**
 * Registers the built-in Engine settings sections and General items as a UI plugin.
 * Heavy settings components are lazy-loaded only when the user opens a section, and
 * `pages` lets the runtime defer plugin activation until Settings opens.
 */
export function registerEngineSettingsPlugin(runtime, { pages, loadEngineSettings = defaultLoadEngineSettings } = {}) {
  return runtime.use({
    id: 'ds-bot.engine-settings',
    name: 'Engine settings',
    ...(Array.isArray(pages) ? { pages } : {}),
  }, (ctx) => {
    const loadWithRetry = attempt => loadEngineSettings(attempt + (ctx.retryCount ?? 0))
    const LazyAccountSection = createRetryableLazy(loadWithRetry, mod => mod.AccountSettingsPage)
    const LazyWebSearchSection = createRetryableLazy(loadWithRetry, mod => mod.WebSearchSettingsPage)
    const LazyPluginsSection = createRetryableLazy(loadWithRetry, mod => mod.PluginsSettingsPage)
    const LazyEngineDiagnosticsSection = createRetryableLazy(loadWithRetry, mod => mod.EngineDiagnosticsSection)
    const LazyAgentPresetsSection = createRetryableLazy(loadWithRetry, mod => mod.AgentPresetsSettingsPage)
    const LazyArchivedSessionsSection = createRetryableLazy(loadWithRetry, mod => mod.ArchivedSessionsPage)
    const LazyDefaultPermissionItem = createRetryableLazy(loadWithRetry, mod => mod.DefaultPermissionPresetItem)
    const LazyNotificationsItem = createRetryableLazy(loadWithRetry, mod => mod.NotificationsRow)

    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'account', priority: 10, meta: { labelKey: 'Account' } }, LazyAccountSection)
    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'web-search', priority: 15, meta: { labelKey: 'Web search' } }, LazyWebSearchSection)
    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'plugins', priority: 20, meta: { labelKey: 'Plugins' } }, LazyPluginsSection)
    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'engine-diagnostics', priority: 25, meta: { labelKey: 'Engine diagnostics' } }, LazyEngineDiagnosticsSection)
    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'agent-presets', priority: 30, meta: { labelKey: 'Agent presets' } }, LazyAgentPresetsSection)
    ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'archived-sessions', priority: 40, meta: { labelKey: 'Archived sessions', surface: 'agent' } }, LazyArchivedSessionsSection)
    ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'language', priority: 1, meta: { sync: true } }, LanguageGeneralItem)
    ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'notifications', priority: 5 }, LazyNotificationsItem)
    ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'permission', priority: 10 }, LazyDefaultPermissionItem)
    ctx.slot({ name: SETTINGS_ACTION_SLOT, id: 'open-document', priority: 0, meta: { sync: true } }, OpenDocumentAction)
  })
}

/**
 * Builds the reactive `dsh` prop consumed by `SettingsDialog`.
 * Sets `ownWindow: true` so `AppearancePage` retains desktop-owned theme/font/material controls.
 */
export function useDshSettingsBridge(registry = defaultSlots, extraProps = {}) {
  const sectionEntries = useSlotEntries(registry, SETTINGS_SECTION_SLOT)
  const iconEntries = useSlotEntries(registry, SETTINGS_SECTION_ICON_SLOT)
  const itemEntries = useSlotEntries(registry, SETTINGS_GENERAL_ITEM_SLOT)
  const actionEntries = useSlotEntries(registry, SETTINGS_ACTION_SLOT)
  const bundleEntries = useSlotEntries(registry, PLUGINS_BUNDLE_CONFIG_SLOT)
  const settingsVersion = useSyncExternalStore(registry.subscribeSettings, registry.getSettingsVersion, registry.getSettingsVersion)
  const runtime = extraProps.runtime ?? pluginRuntime
  const plugins = usePlugins(runtime)

  const readOnly = Boolean(extraProps.readOnly)
  const surfaceMode = extraProps.surfaceMode ?? 'bot'
  const localeVersion = extraProps.localeVersion ?? 0
  const onRestoredSession = extraProps.onRestoredSession
  const onOpenClassicSession = extraProps.onOpenClassicSession
  const onStartPresetCreator = extraProps.onStartPresetCreator

  return useMemo(() => {
    void localeVersion
    void settingsVersion
    const canShowEntry = entry => !readOnly || entry.pluginId === 'ds-bot.engine-settings'
    const effectiveEntries = (entries, show) => {
      const seen = new Set()
      return entries.filter(entry => {
        if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) || !show(entry)) return false
        seen.add(entry.id)
        return true
      })
    }
    const visibleSectionEntries = effectiveEntries(sectionEntries, entry =>
      canShowEntry(entry) && (!entry.meta?.surface || entry.meta.surface === surfaceMode))
    const visibleItemEntries = effectiveEntries(itemEntries, canShowEntry)
    const failedEnginePlugin = plugins.find(p => p.id === 'ds-bot.engine-settings' && p.status === 'error')
    const sections = visibleSectionEntries.map(entry => ({
      id: entry.id,
      label: sectionLabel(entry),
    }))
    if (failedEnginePlugin && !sections.some(s => s.id === 'plugins')) {
      sections.push({ id: 'plugins', label: t('Plugins') })
    }
    const items = visibleItemEntries.map(entry => ({ id: entry.id }))

    const directory = createExtensionSettingsDirectory({
      registry, sectionEntries: visibleSectionEntries, itemEntries: visibleItemEntries, bundleEntries, plugins, readOnly,
    })

    const byName = {
      [SETTINGS_SECTION_SLOT]: visibleSectionEntries,
      [SETTINGS_SECTION_ICON_SLOT]: iconEntries,
      [SETTINGS_GENERAL_ITEM_SLOT]: visibleItemEntries,
      [SETTINGS_ACTION_SLOT]: actionEntries,
    }

    return {
      ownWindow: true,
      pluginSubTarget: true,
      surfaceMode,
      sections,
      items,
      ...directory,
      renderSlot(name, props = {}, options = {}) {
        const list = byName[name] ?? []
        const { only, fallback = null } = options
        if (only !== undefined) {
          const match = list.find(entry => entry.id === only)
          if (!match) {
            if (name === SETTINGS_SECTION_SLOT && only === 'plugins' && failedEnginePlugin) {
              return h('div', { className: 'dsb-slot-error', role: 'alert' },
                h('span', null, failedEnginePlugin.error || t('This view could not be shown.')),
                h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm',
                  onClick: () => { runtime.retry(failedEnginePlugin.id) },
                }, t('Retry')))
            }
            return fallback
          }
          const isPluginManager = name === SETTINGS_SECTION_SLOT && match.pluginId === 'ds-bot.engine-settings' && only === 'plugins'
          const merged = { ...props, readOnly, surfaceMode, runtime, onRestoredSession, onOpenClassicSession, onStartPresetCreator, ...(isPluginManager ? directory : {}) }
          return renderSlotComponent(match, merged, `${name}:${only}`, match.meta?.sync !== true, registry)
        }
        if (list.length === 0) return fallback
        return list.map((entry, idx) => h('span', { key: entry.id ?? idx, className: 'dsb-slot-item' },
          renderSlotComponent(entry, { ...props, readOnly, surfaceMode, runtime, onRestoredSession, onOpenClassicSession, onStartPresetCreator }, `${name}:${entry.id ?? idx}`, entry.meta?.sync !== true, registry)))
      },
    }
  }, [sectionEntries, iconEntries, itemEntries, actionEntries, bundleEntries, settingsVersion, plugins, registry, runtime, readOnly, surfaceMode, localeVersion, onRestoredSession, onOpenClassicSession, onStartPresetCreator])
}
