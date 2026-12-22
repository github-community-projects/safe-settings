/* eslint-disable no-undef */

const Actions = require('../../../../lib/plugins/actions')

describe('Actions', () => {
  let github
  let current
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const repo = { owner: 'my-org', repo: 'my-repo' }

  function configure (settings, nop = false) {
    return new Actions(nop, github, repo, settings, log, [])
  }

  beforeEach(() => {
    current = {
      core: { enabled: true, allowed_actions: 'all', sha_pinning_required: false },
      selected: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['actions/*'] },
      workflow: { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false },
      access: { access_level: 'none' }
    }
    github = {
      request: Object.assign(jest.fn(), {
        endpoint: jest.fn((url, body) => ({ url, body }))
      })
    }
    github.request.mockImplementation(async (route, params) => {
      if (route.startsWith('GET ') && route.endsWith('/actions/permissions')) return { data: current.core }
      if (route.includes('/selected-actions')) {
        if (route.startsWith('GET ')) return { data: current.selected }
        current.selected = { ...current.selected, ...params }
        return { data: {} }
      }
      if (route.endsWith('/permissions/workflow')) {
        if (route.startsWith('GET ')) return { data: current.workflow }
        current.workflow = { ...current.workflow, ...params }
        return { data: {} }
      }
      if (route.endsWith('/permissions/access')) {
        if (route.startsWith('GET ')) return { data: current.access }
        current.access = { ...current.access, ...params }
        return { data: {} }
      }
      if (route.startsWith('PUT ') && route.endsWith('/actions/permissions')) {
        current.core = { ...current.core, ...params }
      }
      return { data: {} }
    })
  })

  it('updates repository permissions including SHA pinning', async () => {
    const plugin = configure({ enabled: false, sha_pinning_required: true })

    await plugin.sync()

    expect(github.request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/actions/permissions',
      expect.objectContaining({
        owner: 'my-org',
        repo: 'my-repo',
        enabled: false,
        allowed_actions: 'all',
        sha_pinning_required: true,
        headers: { 'X-GitHub-Api-Version': '2026-03-10' }
      })
    )
    expect(plugin.hasChanges).toBe(true)
  })

  it('maps allowed action patterns to the API field and preserves block patterns', async () => {
    current.core.allowed_actions = 'selected'
    const patterns = ['actions/checkout@*', '!untrusted/action@*']
    const plugin = configure({ allowed_actions: 'selected', allowed_actions_patterns: patterns })

    await plugin.sync()

    expect(github.request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/actions/permissions/selected-actions',
      expect.objectContaining({
        github_owned_allowed: true,
        verified_allowed: false,
        patterns_allowed: patterns
      })
    )
  })

  it('applies workflow permissions and outside-repository access separately', async () => {
    const plugin = configure({
      default_workflow_permissions: 'read',
      can_approve_pull_request_reviews: true,
      access_level: 'organization'
    })

    await plugin.sync()

    expect(github.request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/actions/permissions/workflow',
      expect.objectContaining({
        default_workflow_permissions: 'read',
        can_approve_pull_request_reviews: true
      })
    )
    expect(github.request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/actions/permissions/access',
      expect.objectContaining({ access_level: 'organization' })
    )
  })

  it('reads selected-action defaults after enabling the selected policy', async () => {
    const plugin = configure({
      allowed_actions: 'selected',
      allowed_actions_patterns: ['actions/checkout@*']
    })

    await plugin.sync()

    const calls = github.request.mock.calls.map(([route]) => route)
    expect(calls.indexOf('PUT /repos/{owner}/{repo}/actions/permissions')).toBeLessThan(
      calls.indexOf('GET /repos/{owner}/{repo}/actions/permissions/selected-actions')
    )
    expect(calls).toContain('PUT /repos/{owner}/{repo}/actions/permissions/selected-actions')
    expect(current.selected).toMatchObject({
      github_owned_allowed: true,
      verified_allowed: false,
      patterns_allowed: ['actions/checkout@*']
    })
  })

  it('does not make writes when the configured state already matches', async () => {
    current.core.sha_pinning_required = true
    const plugin = configure({ sha_pinning_required: true })

    await plugin.sync()

    expect(github.request.mock.calls.some(([route]) => route.startsWith('PUT '))).toBe(false)
    expect(plugin.hasChanges).toBe(false)
  })

  it('rejects selected-action settings when the policy is not selected', async () => {
    const errors = []
    const plugin = new Actions(false, github, repo, { allowed_actions_patterns: ['actions/*'] }, log, errors)

    await expect(plugin.sync()).rejects.toThrow('require allowed_actions: selected')

    expect(github.request.mock.calls.some(([route]) => route.startsWith('PUT '))).toBe(false)
    expect(errors).toHaveLength(1)
  })

  it('returns planned endpoint commands in nop mode', async () => {
    const plugin = configure({ sha_pinning_required: true }, true)

    const result = await plugin.sync()

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      plugin: 'Actions',
      endpoint: 'PUT /repos/{owner}/{repo}/actions/permissions',
      body: expect.objectContaining({ sha_pinning_required: true })
    })
    expect(github.request.mock.calls.some(([route]) => route.startsWith('PUT '))).toBe(false)
  })

  it('ignores a missing repository during a nop sync', async () => {
    const notFound = new Error('Not Found')
    notFound.status = 404
    github.request.mockRejectedValue(notFound)
    const plugin = configure({ sha_pinning_required: true }, true)

    await expect(plugin.sync()).resolves.toEqual([])
  })
})
