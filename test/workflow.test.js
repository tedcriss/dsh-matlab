import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WORKFLOW = join(ROOT, '.github', 'workflows', 'release.yml')

/**
 * Read the release workflow as text.
 *
 * A YAML parser would be a dependency for one assertion set, and the file's
 * shape is the contract: meaningful changes to it are edits to these strings.
 */
async function workflow() {
  return readFile(WORKFLOW, 'utf8')
}

test('a release is manual: no branch push can create a version', async () => {
  const text = await workflow()
  // `workflow_dispatch` is the entry point, and `push` (if kept at all) may
  // only listen to tags — a commit must never publish.
  assert.match(text, /workflow_dispatch:/u)
  const pushBlock = text.match(/\n {2}push:\n([\s\S]*?)\n {2}[a-z]/u)
  assert.ok(pushBlock !== null, 'the workflow declares a push trigger')
  assert.match(pushBlock[1], /tags:/u)
  assert.equal(/branches:/u.test(pushBlock[1]), false, 'a branch push must not trigger a release')
})

test('the release version is an explicit input and re-running it is safe', async () => {
  const text = await workflow()
  assert.match(text, /inputs:[\s\S]*?version:/u)
  assert.match(text, /n newer than package\.json|is not newer than package\.json/u)
  // Every publishing step skips what already exists, so a retry after a failed
  // npm publish does not bump the version again.
  assert.match(text, /already exists/u)
  assert.match(text, /is already on npm/u)
})

test('npm publishing uses the trusted publisher, never a stored token', async () => {
  const text = await workflow()
  // OIDC needs the id-token permission; a NODE_AUTH_TOKEN/NPM_TOKEN secret
  // would be the thing trusted publishing replaces.
  assert.match(text, /id-token: write/u)
  assert.match(text, /npm publish --access public/u)
  assert.equal(/NODE_AUTH_TOKEN|NPM_TOKEN/u.test(text), false)
  assert.equal(/secrets\.NPM/u.test(text), false)
})

test('one pack feeds both asset names, and the release checks its own shape', async () => {
  const text = await workflow()
  // The two names must carry identical bytes, so the second is a copy.
  assert.match(text, /cp dist\/dsh-plugin-matlab\.tgz dist\/dsh-matlab\.tgz/u)
  assert.match(text, /ASSETS: dsh-plugin-matlab\.tgz dsh-matlab\.tgz/u)
  // Without --clobber a concurrent run can never replace verified bytes.
  assert.equal(/--clobber/u.test(text), false)
  assert.match(text, /package\/cordis\.patch\.yml/u)
  // The release build now downloads the three dependencies into the archive
  // before packing it. Both asset names still come from the same `npm pack`.
  assert.match(text, /scripts\/bundle-dependencies\.mjs --out bundle --mode direct/u)
  assert.match(text, /package\/bundle\/manifest\.json/u)
  assert.match(text, /package\/bundle\/win32-x64\/bin\/matlab-mcp-server\.exe/u)
  assert.match(text, /package\/bundle\/linux-x64\/bin\/matlab-mcp-server/u)
  assert.match(text, /package\/bundle\/shared\/toolkits\/matlab-agentic-toolkit\/\.dsh-matlab-release\.json/u)
  assert.match(text, /package\/bundle\/shared\/toolkits\/simulink-agentic-toolkit\/\.dsh-matlab-release\.json/u)
  assert.match(text, /const expected = \["linux-x64", "win32-x64"\]/u)
  assert.match(text, /209715200/u)
  assert.equal(/524288/u.test(text), false, 'the old dependency-free size ceiling must not return')
})
