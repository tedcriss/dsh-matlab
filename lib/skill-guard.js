/**
 * Global catalog guard for MathWorks skills that are disabled in this profile.
 *
 * MathWorks' installer may link the same toolkit skills into DSH's ordinary
 * user skill roots (`~/.agents/skills`). DSH's default filesystem provider then
 * exposes those names even when this connector mounts no catalog of its own.
 * The skill registry has no exclusion API: nearest/secondary entries can only
 * be shadowed at the same name. This module therefore publishes generic,
 * non-invocable shadow candidates for every MathWorks skill the active plugin
 * configuration does not enable, and guards named `skill` loads of those names.
 *
 * The guard is global because permanent disable applies to the whole process;
 * the per-conversation manager applies its own agent-scoped version for
 * temporary disable. Both use official extension points only.
 *
 * @module dsh-matlab/skill-guard
 */

import { homedir } from 'node:os'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { listSkillNames } from './toolkit.js'

/** Provider name used only for disabled MathWorks skills in the global layer. */
export const GLOBAL_SHADOW_PROVIDER_NAME = 'matlab-disabled-guard'

/** Generic placeholder description; the real description is never published by the shadow. */
const UNAVAILABLE_DESCRIPTION = 'Unavailable in this profile.'

const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/**
 * Whether a winning registry summary denotes a MathWorks skill.
 *
 * Provider ownership is primary. External copies are recognized by their
 * resolved installer location or by the official `matlab-` / `simulink-` name
 * prefix when a filesystem provider exposes a symlink at its first path.
 * @param skill - skill summary or candidate.
 * @returns whether this is a MathWorks capability.
 */
export function isMathWorksSkill(skill) {
  if (skill?.provider === 'matlab' || skill?.provider === GLOBAL_SHADOW_PROVIDER_NAME) return true
  const name = typeof skill?.name === 'string' ? skill.name : ''
  if (/^(?:matlab|simulink)-/u.test(name)) return true
  const paths = [skill?.path, skill?.resourceBase?.kind === 'directory' ? skill.resourceBase.path : undefined]
    .filter(value => typeof value === 'string')
    .map(value => value.replaceAll('\\', '/').toLowerCase())
  if (paths.some(path => path.includes('/agentic-toolkits/')
    || path.includes('/.matlab/agentic-toolkits')
    || /\/\.agents\/skills\/(?:matlab|simulink|roadrunner|simbiology|simscape|stateflow|system-composer|model-advisor|polyspace|design-verifier|fault-analyzer)-/u.test(path))) {
    return true
  }
  return false
}

/** Declared skill name from a SKILL.md document, when it is valid. */
function declaredName(text) {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1] ?? ''
  const raw = frontmatter.match(/^name:\s*([^#\r\n]+)/mu)?.[1]?.trim().replace(/^['"]|['"]$/gu, '')
  return raw !== undefined && KEBAB_CASE.test(raw) ? raw : undefined
}

/**
 * Official MathWorks skills linked into DSH's ordinary user roots.
 *
 * Only a symlink/junction resolving into a MathWorks agentic-toolkits install,
 * or a frontmatter naming MathWorks as author, is included. Other user skills
 * in these shared roots remain untouched.
 * @param home - user home directory; injectable for tests.
 * @returns names, possibly empty when the roots do not exist.
 */
export async function externalMathWorksSkillNames(home = homedir()) {
  const names = new Set()
  for (const root of [join(home, '.agents', 'skills'), join(home, '.dsh', 'skills')]) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const directory = join(root, entry.name)
      let official = false
      try {
        const target = (await realpath(directory)).replaceAll('\\', '/').toLowerCase()
        official = target.includes('/agentic-toolkits/') || target.includes('/mathworks/')
      } catch {
        // A broken link is not a visible skill.
        continue
      }
      let text
      try {
        if (!(await stat(join(directory, 'SKILL.md'))).isFile()) continue
        text = await readFile(join(directory, 'SKILL.md'), 'utf8')
      } catch {
        continue
      }
      if (!official) official = /^metadata:\s*$[\s\S]*?^\s+author:\s*["']?MathWorks["']?\s*$/mu.test(text)
      const name = declaredName(text)
      if (official && name !== undefined) names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * Compute every MathWorks skill name that is currently disabled.
 * @param toolkits - discovered MathWorks toolkits.
 * @param enabledGroups - groups selected and not switched off by a master toggle.
 * @param externalNames - names found in external MathWorks links.
 * @returns hidden names.
 */
export async function collectDisabledSkillNames(toolkits, enabledGroups, externalNames = new Set()) {
  const enabled = new Set()
  for (const group of enabledGroups) {
    for (const name of await listSkillNames(group.path)) enabled.add(name)
  }
  const all = new Set(externalNames)
  for (const toolkit of toolkits) {
    for (const group of toolkit.groups) {
      for (const name of await listSkillNames(group.path)) all.add(name)
    }
  }
  return new Set([...all].filter(name => !enabled.has(name)))
}

function shadowCandidates(names) {
  return [...names].sort().map(name => ({
    name,
    description: UNAVAILABLE_DESCRIPTION,
    invocation: { modelInvocable: false, userInvocable: false },
    source: 'runtime',
    provider: GLOBAL_SHADOW_PROVIDER_NAME,
    rank: -1000,
    locator: name,
  }))
}

/**
 * Install the global shadow provider and skill-load guard.
 *
 * State is kept in one mutable holder so remounts update the same registration:
 * the skill registry caches provider observations until `invalidate()` is
 * called, and the guard reads the current hidden set synchronously.
 * @param state - activation state.
 */
export function installGlobalSkillGuard(state) {
  const guard = {
    hidden: new Set(),
    control: undefined,
    dispose: undefined,
    update(names) {
      guard.hidden = new Set(names)
      guard.control?.invalidate?.()
    },
  }
  state.skillGuard = guard
  const { ctx } = state
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['skills'], child => {
    if (state.disposed === true) return
    child.effect(() => {
      guard.dispose = child.skills.registerProvider(control => {
        guard.control = control
        return {
          name: GLOBAL_SHADOW_PROVIDER_NAME,
          list: async () => shadowCandidates(guard.hidden),
          get: async candidate => ({
            name: candidate.name,
            description: UNAVAILABLE_DESCRIPTION,
            invocation: { modelInvocable: false, userInvocable: false },
            source: 'runtime',
            provider: GLOBAL_SHADOW_PROVIDER_NAME,
            content: '',
          }),
        }
      })
      return () => {
        guard.control = undefined
        const dispose = guard.dispose
        guard.dispose = undefined
        if (typeof dispose === 'function') dispose()
      }
    }, 'matlab-agentic: disabled MathWorks skill guard')
  })
  ctx.inject(['tools'], child => {
    if (state.disposed === true) return
    const tools = child.tools ?? child.get?.('tools')
    if (typeof tools?.guard !== 'function') return
    child.effect(() => tools.guard(exec => {
      if (String(exec?.name ?? '') !== 'skill') return undefined
      const name = exec?.arguments?.name
      if (typeof name !== 'string' || !guard.hidden.has(name)) return undefined
      return {
        // Same message and identity as dsh-tool-skill for a nonexistent skill.
        reason: `skill "${name}" is unknown or no longer available`,
        info: { name: 'SkillError', code: 'SKILL_NOT_FOUND' },
      }
    }), 'matlab-agentic: disabled MathWorks skill guard')
  })
}
