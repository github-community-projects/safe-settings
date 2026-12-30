const fs = require('fs')
const vm = require('vm')
const Repository = require('../../lib/plugins/repository')
const MergeDeep = require('../../lib/mergeDeep')

const source = fs.readFileSync(require.resolve('../../smoke-test'), 'utf8')
const phaseSource = source.slice(
  source.indexOf('async function phase28AllowForking ('),
  source.indexOf('\nasync function phase23ConfigLoading (')
)

describe('allow_forking smoke phase', () => {
  let phase, github, state, observer, logFail, compare

  beforeEach(() => {
    state = null
    observer = null
    const notFound = () => Object.assign(new Error('Not found'), { status: 404 })
    const request = async (options, execute) => observer ? observer(() => execute(), options) : execute()
    const update = jest.fn(async params => request({
      method: 'PATCH', url: 'https://api.github.com/repos/test-org/smoke-allow-forking', body: JSON.stringify(params)
    }, () => {
      state.allow_forking = params.allow_forking
      return { data: state }
    }))
    update.endpoint = params => ({ url: 'https://api.github.com/repos/test-org/smoke-allow-forking', body: params })
    github = {
      rest: {
        repos: {
          get: jest.fn(async () => {
            if (!state) throw notFound()
            return { data: { ...state } }
          }),
          createInOrg: jest.fn(async () => { state = { name: 'smoke-allow-forking', topics: [], allow_forking: false } }),
          update,
          delete: jest.fn(async () => { state = null })
        }
      },
      request: { endpoint: options => options },
      hook: {
        wrap: jest.fn((name, callback) => { observer = callback }),
        remove: jest.fn(() => { observer = null })
      }
    }
    logFail = jest.fn()
    phase = vm.runInNewContext(`${phaseSource}\nphase28AllowForking`, {
      ORG: 'test-org',
      orgInstallation: { id: 1, target_type: 'Organization', account: { login: 'test-org' } },
      process: { env: { GH_ORG: 'test-org' } },
      octokit: github,
      logPhase: jest.fn(),
      log: jest.fn(),
      logFail,
      assert: condition => condition,
      URL,
      require: name => {
        if (name === './lib/plugins/repository') return Repository
        throw new Error(`Unexpected dependency ${name}`)
      }
    })
    compare = jest.spyOn(MergeDeep.prototype, 'compareDeep')
    const original = compare.getMockImplementation()
    compare.mockImplementation(function (...args) {
      this.ignorableFields = this.ignorableFields.filter(field => field !== 'allow_forking')
      return original.apply(this, args)
    })
  })

  afterEach(() => {
    compare.mockRestore()
  })

  it('detects the original ignored-field regression and cleans up', async () => {
    compare.mockRestore()
    const original = MergeDeep.prototype.compareDeep
    compare = jest.spyOn(MergeDeep.prototype, 'compareDeep').mockImplementation(function (...args) {
      if (!this.ignorableFields.includes('allow_forking')) this.ignorableFields.push('allow_forking')
      return original.apply(this, args)
    })
    await expect(phase()).rejects.toThrow('NOP reports the lone allow_forking difference')
    expect(github.rest.repos.update).toHaveBeenCalledTimes(1)
    expect(github.rest.repos.delete).toHaveBeenCalledTimes(1)
    expect(observer).toBeNull()
  })

  it('verifies NOP, a single apply and convergence with the corrected comparison', async () => {
    await phase()
    expect(github.rest.repos.update).toHaveBeenCalledTimes(2)
    expect(github.rest.repos.update.mock.calls[0][0].allow_forking).toBe(true)
    expect(github.rest.repos.update.mock.calls[1][0].allow_forking).toBe(false)
    expect(github.rest.repos.delete).toHaveBeenCalledTimes(1)
    expect(observer).toBeNull()
    expect(logFail).not.toHaveBeenCalled()
  })

  it('refuses existing fixtures and does not delete them', async () => {
    state = { name: 'smoke-allow-forking' }
    await expect(phase()).rejects.toThrow('refuses to overwrite existing fixture')
    expect(github.rest.repos.createInOrg).not.toHaveBeenCalled()
    expect(github.rest.repos.delete).not.toHaveBeenCalled()
  })

  it('does not mistake an authorization error for an absent fixture', async () => {
    github.rest.repos.get.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    await expect(phase()).rejects.toThrow('Forbidden')
    expect(github.rest.repos.createInOrg).not.toHaveBeenCalled()
    expect(github.rest.repos.delete).not.toHaveBeenCalled()
  })

  it('cleans up when private forking cannot be enabled', async () => {
    github.rest.repos.update.mockRejectedValue(new Error('Forking disabled by policy'))
    await expect(phase()).rejects.toThrow('Forking disabled by policy')
    expect(github.rest.repos.delete).toHaveBeenCalledTimes(1)
  })
})
