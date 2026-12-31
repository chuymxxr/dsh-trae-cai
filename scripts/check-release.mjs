#!/usr/bin/env node
/**
 * Release consistency checks. No Git repository or third-party package required.
 * Run from any cwd: node scripts/check-release.mjs [--tag vX.Y.Z] [--static-only]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const staticOnly = args.includes('--static-only')
const tagIndex = args.indexOf('--tag')
if (tagIndex >= 0 && !args[tagIndex + 1]) fail('--tag requires a value')
const tag = tagIndex >= 0 ? args[tagIndex + 1] : `v${readJson('package.json').version}`
const errors = []
const checks = []
let passed = 0

function read(relative) {
  return readFileSync(path.join(root, relative), 'utf8')
}
function readJson(relative) {
  return JSON.parse(read(relative))
}
function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}
function check(condition, message) {
  checks.push(message)
  if (condition) {
    passed++
    console.log(`  ✓ ${message}`)
  } else {
    errors.push(message)
    console.error(`  ✗ ${message}`)
  }
}
function checkFile(relative) {
  check(existsSync(path.join(root, relative)), `required file exists: ${relative}`)
}
function resolveExport(value) {
  if (typeof value !== 'string') return undefined
  return value
}

console.log('=== Static release checks ===')
const manifest = readJson('package.json')
const version = manifest.version
check(/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag), `tag has a valid version form: ${tag}`)
check(tag === `v${version}`, `tag ${tag} matches package.json version ${version}`)
check(manifest.name === 'dsh-trae-cai', 'package name is dsh-trae-cai')
check(manifest.repository?.url === 'git+https://github.com/chuymxxr/dsh-trae-cai.git', 'repository URL is the expected GitHub repository')
check(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'bundle patch is declared')
check(typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.length > 0, 'DSH engine range is declared')

const expectedAsset = `dsh-trae-cai-${version}.tgz`
const expectedUrl = `https://github.com/chuymxxr/dsh-trae-cai/releases/download/${tag}/${expectedAsset}`
const readme = read('README.md')
check(readme.includes(expectedUrl), `README install link matches ${tag} and ${expectedAsset}`)
const oldLinks = [...readme.matchAll(/https:\/\/github\.com\/chuymxxr\/dsh-trae-cai\/releases\/download\/[^`\s]+/g)].map(m => m[0])
check(oldLinks.length > 0 && oldLinks.every(url => url === expectedUrl), 'README has no stale hard-coded Release download link')

for (const relative of [
  'lib/index.js', 'client.js', 'cordis.patch.yml', 'icon.svg',
  'locale/zh.json', 'locale/en.json', 'docs/DETAIL.md', 'docs/DETAIL.en.md',
  'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md',
  'DEVELOPMENT.md', 'RELEASE.md', '.github/workflows/release.yml',
  'test/run-all.mjs'
]) checkFile(relative)

for (const relative of ['lib', 'client.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'docs', 'icon.svg', 'README.md', 'CHANGELOG.md', 'DEVELOPMENT.md', 'RELEASE.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  check(manifest.files?.includes(relative), `published files include ${relative}`)
}
check(!manifest.files?.includes('test'), 'test directory is not shipped in the runtime package')
check(!manifest.files?.includes('scripts'), 'development scripts are not shipped in the runtime package')
for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
  if (subpath.includes('*')) continue
  const resolved = resolveExport(target)
  if (resolved) checkFile(resolved.replace(/^\.\//, ''))
}
for (const relative of ['locale/zh.json', 'locale/en.json']) {
  try {
    const locale = readJson(relative)
    check(typeof locale.meta?.title === 'string' && locale.meta.title.length > 0, `${relative} has a display title`)
    check(typeof locale.meta?.description === 'string' && locale.meta.description.length > 0, `${relative} has a display description`)
  } catch (error) {
    check(false, `${relative} is valid JSON: ${error.message}`)
  }
}
const index = read('lib/index.js')
check(/export\s+(async\s+)?function\s+apply|export\s+default/.test(index), 'Host entry exports an apply function or service')
check(!index.includes('dsh-trae-multi.settings.json'), 'runtime entry does not embed user settings')
check(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0, 'runtime package has no unexpected production dependencies')
check(!manifest.scripts?.preinstall && !manifest.scripts?.install && !manifest.scripts?.postinstall, 'runtime package has no install lifecycle scripts')
check(read('test/run-all.mjs').includes('stage1.test.mjs') && read('test/run-all.mjs').includes('stage2.test.mjs') && read('test/run-all.mjs').includes('client.test.mjs') && read('test/run-all.mjs').includes('render.test.mjs'), 'test runner includes all four suites')
const workflow = read('.github/workflows/release.yml')
check(workflow.includes('${{ steps.version.outputs.value }}'), 'workflow uses a version without the tag prefix for asset names')
check(!workflow.includes('dsh-trae-cai-${{ github.ref_name }}.tgz'), 'workflow does not produce an asset URL with a duplicated v prefix')

console.log(`\nStatic checks: ${passed}/${checks.length} passed`)
if (!staticOnly && errors.length === 0) {
  console.log('\n=== Full test suite ===')
  const result = spawnSync(process.execPath, [path.join(root, 'test/run-all.mjs')], { cwd: root, stdio: 'inherit' })
  if (result.error) errors.push(result.error.message)
  else if (result.status !== 0) errors.push(`test runner exited with code ${result.status}`)
}
if (errors.length) {
  console.error(`\nRELEASE CHECK FAILED (${errors.length})`)
  for (const error of errors) console.error(`- ${error}`)
  process.exit(1)
}
console.log(`\nRELEASE CHECK PASSED${staticOnly ? ' (static only)' : ''}: ${tag} → ${expectedAsset}`)
console.log(expectedUrl)
