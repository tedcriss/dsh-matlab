/**
 * Discover MathWorks Agentic Toolkits and the skill groups they declare.
 *
 * The toolkit checkout stays the authority: the plugin reads the file
 * `manifest.yaml` that MathWorks ships, so a new skill group in a future
 * toolkit release appears without a plugin change.
 *
 * @module dsh-matlab/toolkit
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { parseDisplayName, parseMcpServerExtensions, parseSkillGroups } from './yaml-mini.js'

/** Folder name of one toolkit inside a checkout or install root. */
const MANIFEST_FILE = 'manifest.yaml'

/** How a toolkit is classified from its own manifest metadata. */
function classify(displayName, directory) {
  const text = `${displayName ?? ''} ${directory}`.toLowerCase()
  if (text.includes('simulink')) return 'simulink'
  if (text.includes('matlab')) return 'matlab'
  return 'other'
}

/**
 * The name one skill group is stored under in `skillGroups`.
 *
 * The bare group name is unique inside one toolkit but not across them: both
 * MathWorks toolkits ship groups called `aerospace`, `code-generation`, or
 * `signal-processing`. A stored selection therefore names the toolkit too, so
 * turning one switch on cannot silently turn the other toolkit's group on.
 * @param group - a group read from a toolkit.
 * @returns `<kind>:<name>`, for example `simulink:signal-processing`.
 */
export function groupId(group) {
  return `${group.kind}:${group.name}`
}

/**
 * Read one toolkit checkout.
 * @param root - directory containing `manifest.yaml`.
 * @param isDirectory - directory probe used to confirm group folders.
 * @returns the toolkit record, or `undefined` when the manifest is unreadable.
 */
export async function readToolkit(root, isDirectory = defaultIsDirectory) {
  let text
  try {
    text = await readFile(join(root, MANIFEST_FILE), 'utf8')
  } catch {
    // A trimmed checkout without a manifest is still a toolkit: its catalog folders are the groups.
    text = ''
  }
  const displayName = parseDisplayName(text)
  const kind = classify(displayName, root)
  const declared = parseSkillGroups(text)
  const groups = []
  if (declared !== undefined) {
    for (const group of declared) {
      const path = resolve(root, group.path)
      if (await isDirectory(path)) {
        groups.push({ ...group, path, kind, toolkit: root })
        continue
      }
      // A manifest that names a folder a checkout does not carry is stale, not fatal.
      continue
    }
  }
  if (groups.length === 0) {
    // Older or hand-trimmed checkouts have no manifest: every catalog folder is a group.
    for (const entry of await safeReaddir(join(root, 'skills-catalog'))) {
      const path = join(root, 'skills-catalog', entry)
      if (await isDirectory(path)) {
        groups.push({
          name: entry,
          displayName: entry,
          description: '',
          path,
          kind,
          required: entry.endsWith('-core'),
          requiresProducts: [],
          toolkit: root,
        })
      }
    }
  }
  const extensionFiles = (parseMcpServerExtensions(text) ?? []).map(path => resolve(root, path))
  return {
    root,
    displayName: displayName ?? basename(root),
    kind,
    groups,
    extensionFiles,
  }
}

/**
 * Find toolkit checkouts under one folder without assuming MathWorks' directory names.
 * @param parent - install root that may contain toolkits directly or one level down.
 * @param isDirectory - directory probe.
 * @returns toolkit records for every `manifest.yaml` found at depth one or two.
 */
export async function scanToolkits(parent, isDirectory = defaultIsDirectory) {
  const found = []
  const seen = new Set()
  for (const entry of await safeReaddir(parent)) {
    // `<name>.incoming` is a clone still being swapped in, not a toolkit.
    if (entry.endsWith('.incoming')) continue
    const direct = join(parent, entry)
    if (!await isDirectory(direct)) continue
    if (await isDirectory(join(direct, 'skills-catalog'))) {
      if (!seen.has(direct)) {
        seen.add(direct)
        const toolkit = await readToolkit(direct, isDirectory)
        if (toolkit !== undefined) found.push(toolkit)
      }
      continue
    }
    for (const nested of await safeReaddir(direct)) {
      if (nested.endsWith('.incoming')) continue
      const candidate = join(direct, nested)
      if (seen.has(candidate)) continue
      if (!await isDirectory(join(candidate, 'skills-catalog'))) continue
      seen.add(candidate)
      const toolkit = await readToolkit(candidate, isDirectory)
      if (toolkit !== undefined) found.push(toolkit)
    }
  }
  return found
}

/**
 * Collect toolkits from explicit roots and the plugin data folder.
 * @param options - sources in priority order and dependency seams.
 * @returns unique toolkits, the MATLAB catalog first and the Simulink one
 *   second, then anything else in the order it was found. The page and the
 *   mounted catalog both follow this order, so the toolbar does not move when a
 *   background install finishes in a different order.
 *
 *   One catalog per MathWorks toolkit kind: a `toolkitRoots` checkout is found
 *   before the plugin's own download, so an explicit copy wins and a second one
 *   of the same kind is not mounted twice (the same groups would otherwise
 *   appear twice, under one id). A toolkit the plugin cannot classify is always
 *   kept, because `other` is not one catalog.
 */
export async function discoverToolkits(options = {}) {
  const isDirectory = options.isDirectory ?? defaultIsDirectory
  const dataRoots = options.dataRoots ?? []
  const toolkits = []
  const seen = new Set()
  const push = toolkit => {
    if (toolkit === undefined || seen.has(toolkit.root)) return
    seen.add(toolkit.root)
    toolkits.push(toolkit)
  }
  for (const root of options.explicitRoots ?? []) {
    if (!await isDirectory(root)) {
      throw new Error(`matlab-agentic: toolkitRoots entry is not a directory: ${root}`)
    }
    push(await readToolkit(root, isDirectory))
  }
  for (const root of dataRoots) {
    for (const toolkit of await scanToolkits(root, isDirectory)) push(toolkit)
  }
  const ordered = [...toolkits]
    .map((toolkit, index) => ({ toolkit, index }))
    .sort((left, right) => kindRank(left.toolkit.kind) - kindRank(right.toolkit.kind) || left.index - right.index)
    .map(entry => entry.toolkit)
  const found = []
  const kinds = new Set()
  for (const toolkit of ordered) {
    if (toolkit.kind !== 'other') {
      if (kinds.has(toolkit.kind)) continue
      kinds.add(toolkit.kind)
    }
    found.push(toolkit)
  }
  return found
}

/** Which catalog comes first when several toolkits are discovered together. */
function kindRank(kind) {
  if (kind === 'matlab') return 0
  if (kind === 'simulink') return 1
  return 2
}

/**
 * Apply the configured group selection.
 *
 * A group the manifest marks `required` is not the user's to switch off: the
 * toolkit says every user needs it, so a stored selection that omits one still
 * loads it. The page shows the same rule, and this is the authority behind it.
 * @param toolkits - discovered toolkits.
 * @param requested - configured group names (`<kind>:<name>`) or bare group
 *   names; empty or `*` selects every group.
 * @returns selected groups in toolkit order, plus the names that matched nothing.
 */
export function selectSkillGroups(toolkits, requested) {
  const all = toolkits.flatMap(toolkit => toolkit.groups)
  if (requested.length === 0 || requested.includes('*')) {
    const unknown = requested
      .filter(name => name !== '*')
      .filter(name => matches(all, name).length === 0)
    return { groups: [...all], unknown }
  }
  const chosen = new Set()
  const unknown = []
  for (const name of requested) {
    const found = matches(all, name)
    if (found.length === 0) unknown.push(name)
    else for (const group of found) chosen.add(group)
  }
  for (const group of all) {
    if (group.required === true) chosen.add(group)
  }
  return { groups: all.filter(group => chosen.has(group)), unknown }
}

/**
 * The groups a stored selection entry names.
 *
 * `<kind>:<name>` is what this plugin writes and what the Settings page toggles.
 * A bare `<name>` is still accepted: it is the shape every release before the
 * Simulink toolkit wrote, and a profile carrying one keeps working — matching
 * that group in every toolkit, which is what the old list meant.
 * @param all - every group of every discovered toolkit.
 * @param name - one entry of `skillGroups`.
 * @returns the matching groups.
 */
function matches(all, name) {
  const separator = name.indexOf(':')
  if (separator > 0) {
    const kind = name.slice(0, separator)
    const group = name.slice(separator + 1)
    return all.filter(candidate => candidate.kind === kind && candidate.name === group)
  }
  return all.filter(candidate => candidate.name === name)
}

/**
 * Count the skills a group contributes.
 * @param directory - group folder.
 * @returns the number of `<skill>/SKILL.md` bundles, or `0` when unreadable.
 */
export async function countSkills(directory) {
  // A trimmed catalog links individual skills as roots, so the directory itself
  // may already be a skill bundle rather than a group of bundles.
  try {
    if ((await stat(join(directory, 'SKILL.md'))).isFile()) return 1
  } catch {
    // Not a skill bundle; count the bundles beneath it.
  }
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (const entry of entries) {
    // Symlinks count: MathWorks documents linking skills into an agent folder,
    // and a Dirent reports a link rather than a directory.
    try {
      if (!(await isDirectoryOrLink(directory, entry))) continue
    } catch {
      continue
    }
    try {
      if ((await stat(join(directory, entry.name, 'SKILL.md'))).isFile()) count += 1
    } catch {
      // A group may carry non-skill folders such as `scripts`; they are not skills.
    }
  }
  return count
}

/**
 * Read the declared names of the skills one group contains.
 *
 * MathWorks also links an installed toolkit into DSH's ordinary user skill
 * roots. Those copies have the same names as the bundle this plugin discovers,
 * so the names let the connector shadow disabled capabilities contributed by
 * any provider, not only its own mounted filesystem provider.
 * @param directory - group folder, or one skill folder linked as a root.
 * @returns sorted kebab-case skill names; unreadable or invalid bundles are skipped.
 */
export async function listSkillNames(directory) {
  const names = new Set()
  const readName = async (skillDirectory) => {
    try {
      const text = await readFile(join(skillDirectory, 'SKILL.md'), 'utf8')
      const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1] ?? ''
      const raw = frontmatter.match(/^name:\s*([^#\r\n]+)/mu)?.[1]?.trim().replace(/^['"]|['"]$/gu, '')
      const name = raw !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(raw) ? raw : undefined
      if (name !== undefined) names.add(name)
    } catch {
      // A non-skill folder such as scripts is not part of the catalog.
    }
  }
  try {
    if ((await stat(join(directory, 'SKILL.md'))).isFile()) {
      await readName(directory)
      return [...names]
    }
  } catch {
    // Not one linked skill root; scan the group's children below.
  }
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    try {
      if (!(await isDirectoryOrLink(directory, entry))) continue
    } catch {
      continue
    }
    await readName(join(directory, entry.name))
  }
  return [...names].sort()
}

/** Whether a directory entry resolves to a folder, following a symlink or junction. */
async function isDirectoryOrLink(parent, entry) {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  return (await stat(join(parent, entry.name))).isDirectory()
}

async function safeReaddir(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    // Links stay in the list; the caller's `stat`-based probe decides whether the
    // target is a folder, so a symlinked group or skill is not silently dropped.
    return entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name)
  } catch {
    return []
  }
}

async function defaultIsDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
