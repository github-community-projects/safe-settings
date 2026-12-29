const fs = require('fs')
const vm = require('vm')
const Environments = require('../../lib/plugins/environments')

const source = fs.readFileSync(require.resolve('../../smoke-test'), 'utf8')
const phaseSource = source.slice(
  source.indexOf('async function phase28EnvironmentProtectionRules ('),
  source.indexOf('\nasync function teardown ()')
)

describe('environment protection rule smoke phase', () => {
  let github, phase, settings, assertions, policy, observer

  beforeEach(() => {
    settings = { omitDefaults: true, omitClears: false, badLivePayload: false }
    assertions = []
    policy = null
    observer = undefined
    const endpoint = (route, options) => {
      if (typeof route === 'object') return route
      const [method, template] = route.split(' ')
      const { owner, org, repo, environment_name: environmentName, ...body } = options
      return {
        method,
        url: `https://api.github.com${template.replace(/:(\w+)|{(\w+)}/g, (_, a, b) => ({
          owner: owner || org, org, repo, environment_name: environmentName
        })[a || b])}`,
        body
      }
    }
    const request = jest.fn(async (route, options) => {
      const requestOptions = endpoint(route, options)
      const execute = async () => {
        if (route.startsWith('PUT ')) {
          if (requestOptions.body.deployment_branch_policy) policy = requestOptions.body.deployment_branch_policy
          return { data: {} }
        }
        if (route.includes('deployment_protection_rules')) return { data: { custom_deployment_protection_rules: [] } }
        if (route.endsWith('/environments')) {
          return { data: { environments: [{ name: 'smoke-environment', protection_rules: [], deployment_branch_policy: policy }] } }
        }
        return { data: { deployment_branch_policy: policy } }
      }
      return observer ? observer(execute, requestOptions) : execute()
    })
    request.endpoint = endpoint
    github = {
      request,
      paginate: jest.fn(async () => []),
      rest: {
        repos: {
          get: jest.fn(async () => { throw Object.assign(new Error('Not found'), { status: 404 }) }),
          createInOrg: jest.fn(async () => ({})),
          delete: jest.fn(async () => ({}))
        }
      },
      hook: {
        wrap: jest.fn((name, callback) => { observer = callback }),
        remove: jest.fn(() => { observer = undefined })
      }
    }
    class TestEnvironments extends Environments {
      async update (existing, attrs) {
        const original = this.nopifyRequest
        this.nopifyRequest = async (route, options, description) => {
          const live = this.github === github
          if (settings.omitDefaults && !(live && settings.badLivePayload)) {
            for (const field of ['wait_timer', 'prevent_self_review', 'reviewers']) {
              const isDefault = value => Array.isArray(value) ? value.length === 0 : !value
              if (isDefault(attrs[field]) && (settings.omitClears || isDefault(existing[field]))) delete options[field]
            }
          }
          return original.call(this, route, options, description)
        }
        return super.update(existing, attrs)
      }
    }
    phase = vm.runInNewContext(`${phaseSource}\nphase28EnvironmentProtectionRules`, {
      ORG: 'test-org',
      octokit: github,
      structuredClone,
      URL,
      logPhase: jest.fn(),
      log: jest.fn(),
      logFail: jest.fn(),
      assert: (condition, message) => { assertions.push({ condition, message }); return condition },
      require: name => {
        if (name !== './lib/plugins/environments') throw new Error(`Unexpected dependency ${name}`)
        return TestEnvironments
      }
    })
  })

  it('checks individual set/clear requests and the live update and convergence', async () => {
    await phase()
    expect(assertions).toHaveLength(16)
    expect(assertions.every(({ condition }) => condition)).toBe(true)
    expect(github.rest.repos.delete).toHaveBeenCalledWith({ owner: 'test-org', repo: 'smoke-environment-rules' })
    expect(github.hook.remove).toHaveBeenCalled()
  })

  it('detects the original default-field regression before creating a fixture', async () => {
    settings.omitDefaults = false
    await expect(phase()).rejects.toThrow('unrelated default rule fields are omitted')
    expect(github.rest.repos.createInOrg).not.toHaveBeenCalled()
  })

  it('detects a regression that omits fields needed to clear rules', async () => {
    settings.omitClears = true
    await expect(phase()).rejects.toThrow('wait_timer is sent when clearing')
  })

  it('refuses to reuse an existing fixture', async () => {
    github.rest.repos.get.mockResolvedValue({ data: {} })
    await expect(phase()).rejects.toThrow('refuses to overwrite existing fixture')
    expect(github.rest.repos.createInOrg).not.toHaveBeenCalled()
    expect(github.rest.repos.delete).not.toHaveBeenCalled()
  })

  it('removes its owned fixture and hook when the live request is wrong', async () => {
    settings.badLivePayload = true
    await expect(phase()).rejects.toThrow('without default protection rules')
    expect(github.rest.repos.delete).toHaveBeenCalledWith({ owner: 'test-org', repo: 'smoke-environment-rules' })
    expect(github.hook.remove).toHaveBeenCalled()
  })
})
