// Settings dialog: a nav rail beside the page, with search on top. A domain with several
// parts shows them as discrete tabs; every existing openSettings(page, id) route resolves
// to its group and opens its tab directly.
export const SETTINGS_GROUPS = [
  { id: 'overview', label: 'Overview', icon: 'overview', pages: [['overview', 'Overview']], section: 'top' },
  { id: 'account', label: 'Account', icon: 'account', pages: [['account', 'Account']], section: 'main' },
  { id: 'general', label: 'General', icon: 'general', pages: [['general', 'General'], ['shortcuts', 'Shortcuts']], tabbed: true, section: 'main' },
  { id: 'appearance', label: 'Appearance', icon: 'appearance', pages: [['appearance', 'Appearance']], section: 'main' },
  {
    id: 'models',
    label: 'Models',
    icon: 'models',
    pages: [['models', 'Providers'], ['model-defaults', 'Defaults and uses'], ['local-agents', 'Local agents'], ['bot-models', 'Bot models'], ['deepseek-services', 'DeepSeek services']],
    section: 'main',
  },
  {
    id: 'team',
    label: 'Team',
    icon: 'bots',
    pages: [['bots', 'Bots'], ['groups', 'Group chats'], ['schedules', 'Scheduled tasks']],
    section: 'main',
  },
  {
    id: 'connect',
    label: 'Connect',
    icon: 'connectors',
    pages: [['connectors', 'Connectors'], ['im', 'IM'], ['phone', 'Phone'], ['api', 'API']],
    section: 'main',
  },
  {
    id: 'tools',
    label: 'Tools',
    icon: 'capabilities',
    pages: [['computer', 'Computer use'], ['browser', 'Browser'], ['web-search', 'Web search'], ['capabilities', 'Capabilities'], ['secrets', 'Secrets']],
    section: 'main',
  },
  { id: 'plugins', label: 'Plugins and MCP', icon: 'plugins', pages: [['plugins', 'Plugins and MCP']], section: 'main' },
  { id: 'usage', label: 'Usage', icon: 'usage', pages: [['usage', 'Usage']], section: 'main' },
  {
    id: 'about',
    label: 'About DS Bot',
    icon: 'about',
    pages: [['about', 'About'], ['privacy', 'Privacy'], ['feedback', 'Feedback']],
    section: 'last',
  },
]

// `guide` was the landing page before Overview.
const GROUP_ALIASES = { team: 'bots', connect: 'connectors', tools: 'computer', guide: 'overview' }

// Canonical destinations for settings that can be reached from more than one surface.
const CANONICAL_SETTINGS = {
  'default-model': { page: 'model-defaults', scope: 'Team' },
  'approval-model': { page: 'model-defaults', scope: 'Team' },
  'memory-review-model': { page: 'model-defaults', scope: 'Team' },
  'enter-send': { page: 'general', scope: 'Team' },
  'enter-while-running': { page: 'general', scope: 'Team' },
  'default-agent-preset': { page: 'general', scope: 'Team' },
  'team-workspace': { page: 'general', scope: 'Team' },
  'data-location': { page: 'general', scope: 'This computer' },
}

export function settingDestination(id) {
  const route = Object.hasOwn(CANONICAL_SETTINGS, id) ? CANONICAL_SETTINGS[id] : null
  return route ? { ...route, anchor: id } : null
}

export function canonicalPage(page, { hasProviders = true } = {}) {
  if (page === 'models' && !hasProviders) return 'bot-models'
  return Object.hasOwn(GROUP_ALIASES, page) ? GROUP_ALIASES[page] : page
}

export function settingsPageInfo(page) {
  for (const group of SETTINGS_GROUPS) {
    const match = group.pages.find(([id]) => id === page)
    if (match) return { group: group.label, section: match[1], icon: group.icon }
  }
  return null
}
