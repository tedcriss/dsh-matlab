import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WORKFLOW = join(ROOT, '.github', 'workflows', 'refresh-release.yml')

async function workflow() {
  return readFile(WORKFLOW, 'utf8')
}

test('a refresh runs weekly and on demand, never on a push', async () => {
  const text = await workflow()
  assert.match(text, /workflow_dispatch:/u)
  assert.match(text, /schedule:\s*\n(?:\s*#[^\n]*\n)*\s*- cron: '0 19 \* \* 6'/u)
  assert.equal(/^\s+push:/mu.test(text), false)
  assert.equal(/^\s+release:/mu.test(text), false)
  assert.equal(/^\s+repository_dispatch:/mu.test(text), false)
})

test('a refresh serializes with normal releases and can only write its assets', async () => {
  const text = await workflow()
  assert.match(text, /concurrency:\s*\n\s*group: release\s*\n\s*cancel-in-progress: false/u)
  assert.match(text, /permissions:\s*\n\s*contents: write/u)
  assert.equal(/id-token:/u.test(text), false)
  assert.equal(/secrets\.NPM|NODE_AUTH_TOKEN/u.test(text), false)
})

test('a refresh builds the released tag, not the default branch', async () => {
  const text = await workflow()
  assert.match(text, /repos\/\$GITHUB_REPOSITORY\/releases\/latest/u)
  assert.match(text, /git checkout --detach "\$commit"/u)
  assert.match(text, /\$current" != "\$version"/u)
  assert.match(text, /packageVersion !== process\.env\.RELEASE_VERSION/u)
  assert.equal(/git (push|tag|commit)\b/u.test(text), false)
  assert.equal(/npm publish\b/u.test(text), false)
})

test('a refresh bundles upstream latest and replaces both release asset names', async () => {
  const text = await workflow()
  assert.match(text, /scripts\/bundle-dependencies\.mjs --out bundle --mode direct/u)
  assert.match(text, /packageVersion: manifest\.packageVersion/u)
  assert.match(text, /server\.verified !== true/u)
  assert.match(text, /cp dist\/dsh-plugin-matlab\.tgz dist\/dsh-matlab\.tgz/u)
  assert.match(text, /gh release upload "\$RELEASE_TAG" dist\/dsh-plugin-matlab\.tgz dist\/dsh-matlab\.tgz --clobber/u)
  // A replacement is complete only after both remote digests equal the new build.
  assert.match(text, /gh release view "\$RELEASE_TAG" --json assets/u)
  assert.match(text, /"\$actual" != "sha256:\$expected"/u)
  assert.match(text, /209715200/u)
})
