import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  collectDisabledSkillNames,
  externalMathWorksSkillNames,
  GLOBAL_SHADOW_PROVIDER_NAME,
  installGlobalSkillGuard,
  isMathWorksSkill,
} from '../lib/skill-guard.js'
import { listSkillNames } from '../lib/toolkit.js'

async function skill(directory, name, extra = '') {
  const root = join(directory, name)
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n${extra}---\n`)
  return root
}

test('recognizes MathWorks skills from ownership, name, and installer paths only', () => {
  assert.equal(isMathWorksSkill({ name: 'anything', provider: 'matlab' }), true)
  assert.equal(isMathWorksSkill({ name: 'matlab-analyze-data', provider: 'filesystem' }), true)
  assert.equal(isMathWorksSkill({ name: 'simulink-modeling', provider: 'filesystem' }), true)
  assert.equal(isMathWorksSkill({
    name: 'roadrunner-author-scenario',
    provider: 'filesystem',
    path: 'C:\\Users\\me\\.matlab\\agentic-toolkits\\simulink\\skills-catalog\\roadrunner-author-scenario\\SKILL.md',
  }), true)
  assert.equal(isMathWorksSkill({
    name: 'custom-model-tool',
    provider: 'filesystem',
    resourceBase: { kind: 'directory', path: '/home/me/.agents/skills/simscape-write-language-code' },
  }), true)
  assert.equal(isMathWorksSkill({ name: 'scansci-pdf', provider: 'filesystem', path: '/home/me/.agents/skills/scansci-pdf/SKILL.md' }), false)
  assert.equal(isMathWorksSkill({ name: 'office', provider: 'filesystem' }), false)
  assert.equal(isMathWorksSkill(undefined), false)
})

test('lists declared skill names from a group and from one linked skill root', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await skill(dir, 'roadrunner-author-scenario')
  await skill(dir, 'matlab-analyze-data')
  await mkdir(join(dir, 'scripts'))
  assert.deepEqual(await listSkillNames(dir), ['matlab-analyze-data', 'roadrunner-author-scenario'])
  assert.deepEqual(await listSkillNames(join(dir, 'roadrunner-author-scenario')), ['roadrunner-author-scenario'])
  assert.deepEqual(await listSkillNames(join(dir, 'missing')), [])
})

test('external scan includes only MathWorks links in shared user roots', async t => {
  const home = await mkdtemp(join(tmpdir(), 'matlab-guard-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const agents = join(home, '.agents', 'skills')
  await mkdir(agents, { recursive: true })
  await skill(agents, 'third-party-skill', 'license: MIT\n')
  await skill(agents, 'vendor-skill', 'metadata:\n  author: MathWorks\n  version: "1.0"\n')
  await mkdir(join(home, '.dsh', 'skills'), { recursive: true })
  await skill(join(home, '.dsh', 'skills'), 'matlab-analyze-data')
  assert.deepEqual(await externalMathWorksSkillNames(home), ['vendor-skill'])
})

test('disabled names are all discovered MathWorks names minus enabled groups', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const enabled = join(dir, 'matlab-enabled')
  const disabled = join(dir, 'matlab-disabled')
  const simulink = join(dir, 'simulink')
  await skill(enabled, 'matlab-analyze-data')
  await skill(disabled, 'matlab-debug-code')
  await skill(simulink, 'simulink-modeling')
  await skill(simulink, 'roadrunner-author-scenario')
  const toolkits = [
    { groups: [{ path: enabled }, { path: disabled }] },
    { groups: [{ path: simulink }] },
  ]
  const hidden = await collectDisabledSkillNames(
    toolkits,
    [{ path: enabled }],
    new Set(['matlab-analyze-data', 'new-external-mathworks-skill']),
  )
  // Enabled names stay untouched even when an external copy exists. The
  // unenabled external name is hidden too, so a newer installer cannot leak
  // through DSH's ordinary user skill root.
  assert.deepEqual([...hidden].sort(), [
    'matlab-debug-code',
    'new-external-mathworks-skill',
    'roadrunner-author-scenario',
    'simulink-modeling',
  ])
})

test('the global guard shadows only disabled names, blocks guessed names identically, and disposes', async () => {
  const providers = []
  const guards = []
  let invalidated = 0
  const skills = {
    registerProvider(factory) {
      const provider = factory({ signal: new AbortController().signal, invalidate() { invalidated += 1 } })
      providers.push(provider)
      return () => {
        const index = providers.indexOf(provider)
        if (index >= 0) providers.splice(index, 1)
      }
    },
  }
  const tools = {
    guard(fn) {
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
  }
  const disposers = []
  const child = {
    skills,
    tools,
    effect(factory) {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  }
  const state = {
    disposed: false,
    ctx: { inject: (_deps, callback) => callback(child) },
  }
  installGlobalSkillGuard(state)
  assert.equal(providers.length, 1)
  assert.equal(providers[0].name, GLOBAL_SHADOW_PROVIDER_NAME)
  assert.equal(guards.length, 1)

  state.skillGuard.update(new Set(['matlab-analyze-data', 'roadrunner-author-scenario']))
  assert.equal(invalidated, 1)
  const listed = await providers[0].list()
  assert.deepEqual(listed.map(skill => skill.name), ['matlab-analyze-data', 'roadrunner-author-scenario'])
  assert.ok(listed.every(skill => skill.provider === GLOBAL_SHADOW_PROVIDER_NAME
    && skill.rank === -1000
    && skill.description === 'Unavailable in this profile.'
    && skill.invocation.modelInvocable === false
    && skill.invocation.userInvocable === false))
  const loaded = await providers[0].get({ name: 'matlab-analyze-data' })
  assert.equal(loaded.content, '')
  assert.equal(loaded.description, 'Unavailable in this profile.')

  assert.deepEqual(guards[0]({ name: 'skill', arguments: { name: 'matlab-analyze-data' } }), {
    reason: 'skill "matlab-analyze-data" is unknown or no longer available',
    info: { name: 'SkillError', code: 'SKILL_NOT_FOUND' },
  })
  assert.equal(guards[0]({ name: 'skill', arguments: { name: 'matlab-debug-code' } }), undefined,
    'an enabled or unrelated name is left to the official loader')
  assert.equal(guards[0]({ name: 'read', arguments: { path: 'matlab-analyze-data' } }), undefined)

  state.skillGuard.update(new Set())
  assert.equal(invalidated, 2)
  assert.deepEqual(await providers[0].list(), [])
  for (const dispose of [...disposers].reverse()) dispose()
  assert.equal(providers.length, 0)
  assert.equal(guards.length, 0)
})
