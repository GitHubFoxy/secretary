import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const version = JSON.parse(readFileSync('node_modules/tla/package.json')).version
assert.equal(version, '0.0.22')
console.log('tla', version)
writeFileSync('package.json', '{"type":"module"}')
const source = readFileSync('session.tla.ts', 'utf8')

for (const mode of ['legacy', 'fixed']) {
  const legacy = mode === 'legacy'
  const model = source.replace('let fixed = false', 'let fixed = ' + !legacy)
  const file = mode + '.tla.ts'
  writeFileSync(file, model)
  const { status, stdout, stderr } = spawnSync(process.execPath,
    ['node_modules/tla/dist/cli.js', file], { encoding: 'utf8' })
  console.log(mode, 'exit', status)
  console.log(stdout)
  assert.equal(stderr, '')
  assert.equal(status, legacy ? 12 : 0)
  if (legacy) {
    assert.deepEqual(stdout.match(/^Error:.*$/gm), [
      'Error: Invariant noUnrequestedRetry is violated.',
      'Error: The behavior up to this point is:',
    ])
    const states = stdout.split(/^State \d+: </m).slice(1)
    assert.deepEqual(states.map(s => s.split(' ')[0]),
      ['Initial', 'start', 'failBeforeDispatch', 'passiveRestart'])
    for (const field of ['queued = TRUE', 'running = TRUE', 'starts = 2', 'manual = 0', 'reports = 1']) {
      assert.ok(states[3].includes('/\\ ' + field + '\n'), field)
    }
  } else {
    assert.doesNotMatch(stdout, /^Error:/m)
    assert.match(stdout, /^Model checking completed\. No error has been found\.$/m)
    assert.match(stdout, /, 0 states left on queue\./)
  }

  // Запускаем те же переходы напрямую, включая шаг после контрпримера.
  writeFileSync('control.ts', model + `
    import assert from 'node:assert/strict'
    start()
    failBeforeDispatch()
    passiveRestart()
    if (fixed) {
      passiveRestart()
      assert.equal(restarts, 2)
      manualRetry()
      success()
      assert.deepEqual([starts, manual, reports, queued, running, noUnrequestedRetry()],
        [2, 1, 1, false, false, true])
      console.log('fixed: manualRetry → success OK')
    } else {
      failBeforeDispatch()
      assert.deepEqual([starts, manual, reports, queued], [2, 0, 2, true])
      console.log('legacy: reports = 2 OK')
    }
  `)
  await import('./control.ts?' + mode)
}
