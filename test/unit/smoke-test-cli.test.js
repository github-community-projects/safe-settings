const { spawnSync } = require('child_process')
const { mkdtempSync, copyFileSync, rmdirSync, unlinkSync, writeFileSync } = require('fs')
const os = require('os')
const path = require('path')

describe('smoke test CLI preflight', () => {
  let directory

  beforeAll(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'safe-settings-smoke-'))
    copyFileSync(path.resolve(__dirname, '../../smoke-test.js'), path.join(directory, 'smoke-test.js'))
    writeFileSync(path.join(directory, '.env'), '')
  })

  afterAll(() => {
    unlinkSync(path.join(directory, 'smoke-test.js'))
    unlinkSync(path.join(directory, '.env'))
    rmdirSync(directory)
  })

  it.each([
    [['--phase', '23,nope'], /Invalid smoke-test phase/],
    [['--phase', '999'], /No matching smoke-test phases/],
    [['--phase', '15'], /GH_TOKEN env var is required/]
  ])('rejects %j before authenticating', (args, message) => {
    const result = spawnSync(process.execPath, ['smoke-test.js', ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 5000,
      env: {}
    })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(message)
  })
})
