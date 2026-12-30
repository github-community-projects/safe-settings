const fs = require('fs')
const vm = require('vm')
const RealRepository = require('../../lib/plugins/repository')
const MergeDeep = require('../../lib/mergeDeep')

const source = fs.readFileSync(require.resolve('../../smoke-test'), 'utf8')
const phaseSource = source.slice(
  source.indexOf('async function phase28AllowForking ('),
  source.indexOf('\nasync function phase27PrCommentSummary (')
)
const missing = () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))

describe('allow_forking smoke phase', () => {
  let phase, github, fixture, observer, ignored, logFail, Repository
  const target = { owner: 'test-org', repo: 'smoke-allow-forking' }

  beforeEach(() => {
    fixture = null
    observer = null
    ignored = false
    const request = async (method, body) => {
      const options = { method, url: 'https://api.github.com/repos/test-org/smoke-allow-forking', body }
      const execute = async () => {
        fixture.allow_forking = body.allow_forking
        return { data: fixture }
      }
      return observer ? observer(execute, options) : execute()
    }
    request.endpoint = options => options
    github = {
      request,
      rest: {
        repos: {
          get: jest.fn(async () => fixture ? { data: { ...fixture } } : missing()),
          createInOrg: jest.fn(async () => { fixture = { name: target.repo, topics: [], allow_forking: false } }),
          update: jest.fn(async params => request('PATCH', { allow_forking: params.allow_forking })),
          delete: jest.fn(async () => { fixture = null })
        }
      },
      hook: {
        wrap: jest.fn((name, callback) => { observer = callback }),
        remove: jest.fn(() => { observer = null })
      }
    }
    github.rest.repos.update.endpoint = params => ({
      url: 'https://api.github.com/repos/test-org/smoke-allow-forking',
      body: JSON.stringify(params)
    })
    Repository = class {
      constructor (nop, client, repo, settings) {
        this.nop = nop
        this.settings = settings
      }

      async sync () {
        this.hasChanges = !ignored && fixture.allow_forking !== this.settings.allow_forking
        if (!this.hasChanges) return []
        if (this.nop) {
          return [
            { action: { additions: {}, modifications: { name: target.repo, allow_forking: false }, deletions: {} } },
            { action: { msg: 'Update Repo' } }
          ]
        }
        await github.rest.repos.update({ ...target, ...this.settings })
      }
    }
    logFail = jest.fn()
    phase = vm.runInNewContext(`${phaseSource}\nphase28AllowForking`, {
      ORG: target.owner,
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
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('checks NOP, one apply and convergence, then deletes the owned fixture', async () => {
    await phase()
    expect(github.rest.repos.update).toHaveBeenCalledTimes(2)
    expect(github.rest.repos.update).toHaveBeenNthCalledWith(1, { ...target, allow_forking: true })
    expect(github.rest.repos.update).toHaveBeenNthCalledWith(2, { ...target, allow_forking: false })
    expect(github.rest.repos.delete).toHaveBeenCalledWith(target)
    expect(logFail).not.toHaveBeenCalled()
  })

  it('detects an ignored allow_forking difference and still removes the fixture', async () => {
    ignored = true
    await expect(phase()).rejects.toThrow('NOP detects only the allow_forking modification')
    expect(github.rest.repos.update).toHaveBeenCalledTimes(1)
    expect(github.rest.repos.delete).toHaveBeenCalledWith(target)
  })

  it.each([false, true])('exercises the real repository plugin with allow_forking ignored=%s', async isIgnored => {
    Repository = RealRepository
    const compareDeep = MergeDeep.prototype.compareDeep
    jest.spyOn(MergeDeep.prototype, 'compareDeep').mockImplementation(function (...args) {
      this.ignorableFields = this.ignorableFields.filter(field => field !== 'allow_forking')
      if (isIgnored) this.ignorableFields.push('allow_forking')
      return compareDeep.apply(this, args)
    })

    if (isIgnored) {
      await expect(phase()).rejects.toThrow('NOP detects only the allow_forking modification')
      expect(github.rest.repos.update).toHaveBeenCalledTimes(1)
    } else {
      await phase()
      expect(github.rest.repos.update).toHaveBeenCalledTimes(2)
      expect(github.rest.repos.update).toHaveBeenLastCalledWith(expect.objectContaining({ allow_forking: false }))
    }
    expect(github.rest.repos.delete).toHaveBeenCalledWith(target)
  })

  it('refuses existing fixtures and does not treat access failures as absence', async () => {
    github.rest.repos.get.mockResolvedValueOnce({ data: {} })
    await expect(phase()).rejects.toThrow('refuses to overwrite existing fixture')
    github.rest.repos.get.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    await expect(phase()).rejects.toThrow('Forbidden')
    expect(github.rest.repos.createInOrg).not.toHaveBeenCalled()
    expect(github.rest.repos.delete).not.toHaveBeenCalled()
  })

  it('fails and cleans up if the organization cannot enable private forking', async () => {
    github.rest.repos.update.mockResolvedValueOnce({})
    await expect(phase()).rejects.toThrow('test organization must allow private repository forks')
    expect(github.rest.repos.delete).toHaveBeenCalledWith(target)
  })

  it('reports cleanup failures', async () => {
    github.rest.repos.delete.mockRejectedValue(new Error('Deletion failed'))
    await phase()
    expect(logFail).toHaveBeenCalledWith('28: fixture cleanup failed: Deletion failed')
  })
})
