/**
 * Single-process test runner for cai.
 *
 * NEVER uses `node --test` or `child_process.spawn` (sandbox EPERM on Windows).
 * Run directly with node (or Electron's embedded Node via ELECTRON_RUN_AS_NODE=1).
 */

process.stdout.write('=== Suite 1: stage1 (credentials, accounts, three-book engine) ===\n')
const { runRegisteredTests } = await import('./stage1.test.mjs')
const s1 = await runRegisteredTests('stage1 (summary)')

process.stdout.write('\n=== Suite 2: stage2 (catalog, adapter, host, OAuth loopback) ===\n')
// stage2.test.mjs runs its own tests when process.argv[1] ends with stage2.test.mjs;
// when imported from run-all.mjs it does not auto-run, so invoke via dynamic import runner:
const s2 = await runStage2Module()

process.stdout.write('\n=== Suite 3: client (slots, isolation, readout toggles) ===\n')
const { runClientTests } = await import('./client.test.mjs')
const s3 = await runClientTests()

process.stdout.write('\n=== Suite 4: render (full component tree ReferenceError guard) ===\n')
const { runRenderTests } = await import('./render.test.mjs')
const s4 = await runRenderTests()

const totalPassed = s1.passed + s2.passed + s3.passed + s4.passed
const totalTests = s1.total + s2.total + s3.total + s4.total
const totalFailed = s1.failed + s2.failed + s3.failed + s4.failed
process.stdout.write(`\n=========================================\nTOTAL: ${totalPassed}/${totalTests} passed, ${totalFailed} failed\n=========================================\n`)
if (totalFailed > 0 || process.exitCode) process.exitCode = 1
process.exit(process.exitCode || 0)

async function runStage2Module() {
  // stage2.test.mjs auto-runs its tests when process.argv[1] matches, otherwise we run its exported-free suite by re-executing in a fresh module context via reading source and appending an explicit export call.
  const fs = await import('node:fs/promises')
  const url = new URL('./stage2.test.mjs', import.meta.url)
  const src = await fs.readFile(url, 'utf8')
  const stripped = src.replace(/if \(import\.meta\.url[\s\S]*$/, `
export async function runStage2Suite() {
  let passed = 0, failed = 0
  for (const { name, fn } of tests) {
    try { await fn(); passed++; process.stdout.write('  \\u2713 ' + name + '\\n') }
    catch (e) { failed++; process.stderr.write('  \\u2717 ' + name + '\\n    ' + (e?.stack || e) + '\\n') }
  }
  process.stdout.write('\\n[stage2] ' + passed + '/' + tests.length + ' passed\\n')
  return { passed, total: tests.length, failed }
}
`)
  // Write temporary sibling module so relative imports still resolve to ../lib/*
  const tmpUrl = new URL('./.stage2-inline.mjs', import.meta.url)
  await fs.writeFile(tmpUrl, stripped, 'utf8')
  try {
    const mod = await import(tmpUrl.href)
    return await mod.runStage2Suite()
  } finally {
    await fs.rm(tmpUrl, { force: true })
  }
}
