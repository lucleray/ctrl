// Static site for ctrl.lucleray.com. Keep the logo and catalog visible without JavaScript.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const site = dirname(fileURLToPath(import.meta.url))
const dist = join(site, 'dist')

const more = {
  Sessions: [
    'Nested child sessions', 'Drag between spaces', 'Per-space instructions', 'Per-space models',
    'Status dots', 'Background task indicators', 'Mute a session', 'Archive with undo',
  ],
  Navigation: [
    'Jump with ⌘1–9', 'New chat with ⌘N', 'New session here with ⌘T', 'Search by space',
    'Recent sessions', 'Reopen archived chats', 'Resizable sidebars', 'Custom shortcuts',
  ],
  Context: [
    'Drop files into a prompt', 'Drag links into chat', 'Archive old links', 'Slack threads',
    'Linear issues', 'Notion pages', 'Session mentions', 'Wrapped terminal links',
  ],
  Tools: [
    'MCP health checks', 'CLI login alerts', 'Searchable settings', 'Installed skills list',
    'Custom sounds', 'Light and dark modes', 'Adjustable text size', 'Automatic updates',
  ],
  Agents: [
    'Terminal and chat views', 'Model favorites', 'API keys per session', 'Background shells',
    'Parallel agent tasks', 'Automatic pool sizing', 'Worktree cleanup',
  ],
  Experimental: [
    'Phone access over Tailscale', 'Remote approvals', 'Floating companion', 'Start from a browser tab',
    'Global session shortcuts', 'Live prompt steering', 'Spend and context meters',
  ],
}
const catalog = Object.entries(more).map(([group, items]) =>
  `<div><h3>${group}</h3><ul>${items.map(item => `<li>${item}</li>`).join('')}</ul></div>`
).join('\n')

// A resting waveform, also used when motion is reduced.
const levels = [1, 2, 1, 3, 2, 4, 3, 5, 7, 5, 4, 6, 8, 11, 8, 6, 5, 9, 13, 16, 12, 9, 11, 7, 5, 8, 6, 3, 4, 2]
const meter = `<div class="meter">${levels.map(level =>
  `<i style="--level:${level}"></i>`
).join('')}</div>`

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })
const html = readFileSync(join(site, 'index.html'), 'utf8')
  .replaceAll('<!--METER-->', meter)
  .replace('<!--COUNT-->', Object.values(more).flat().length)
  .replace('<!--CATALOG-->', catalog)
writeFileSync(join(dist, 'index.html'), html)
for (const file of ['style.css', 'main.js', 'assets']) {
  cpSync(join(site, file), join(dist, file), { recursive: true })
}
cpSync(join(site, '../build/icon.png'), join(dist, 'icon.png'))
console.log(`site built into ${dist}`)
