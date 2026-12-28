const { when } = require('jest-when')
const any = require('@travi/any')
const Teams = require('../../../../lib/plugins/teams')

describe('Teams', () => {
  let github
  const addedTeamName = 'added'
  const addedTeamId = any.integer()
  const updatedTeamName = 'updated-permission'
  const updatedTeamId = any.integer()
  const removedTeamName = 'removed'
  const removedTeamId = any.integer()
  const unchangedTeamName = 'unchanged'
  const unchangedTeamId = any.integer()
  const org = 'bkeepers'

  function configure (config) {
    const log = { debug: jest.fn(), info: jest.fn(), error: jest.fn(), warn: console.warn }
    const errors = []
    return new Teams(undefined, github, { owner: 'bkeepers', repo: 'test' }, config, log, errors)
  }

  beforeEach(() => {
    github = {
      paginate: jest.fn()
        .mockImplementation(async (fetchOrRoute) => {
          if (typeof fetchOrRoute === 'function') {
            const response = await fetchOrRoute()
            return response.data
          }
          return []
        }),
      rest: {
        teams: {
          create: jest.fn().mockResolvedValue(),
          getByName: jest.fn(),
          addOrUpdateRepoPermissionsInOrg: jest.fn().mockResolvedValue()
        },
        repos: {
          listTeams: jest.fn().mockResolvedValue({
            data: [
              { id: unchangedTeamId, slug: unchangedTeamName, permission: 'push' },
              { id: removedTeamId, slug: removedTeamName, permission: 'push' },
              { id: updatedTeamId, slug: updatedTeamName, permission: 'pull' }
            ]
          })
        }
      },
      request: Object.assign(jest.fn().mockResolvedValue(), { endpoint: jest.fn().mockReturnValue({ url: 'endpoint-stub', body: {} }) })
    }
  })

  describe('sync', () => {
    it('syncs teams', async () => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' },
        { name: updatedTeamName, permission: 'admin' },
        { name: addedTeamName, permission: 'pull' }
      ])

      when(github.rest.teams.getByName)
        .defaultResolvedValue({})
        .calledWith({ org: 'bkeepers', team_slug: addedTeamName })
        .mockResolvedValue({ data: { id: addedTeamId } })

      await plugin.sync()

      expect(github.request).toHaveBeenCalledWith(
        'PUT /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        {
          org,
          owner: org,
          repo: 'test',
          team_id: updatedTeamId,
          team_slug: updatedTeamName,
          permission: 'admin'
        }
      )

      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).toHaveBeenCalledWith({
        org,
        team_id: addedTeamId,
        team_slug: addedTeamName,
        owner: org,
        repo: 'test',
        permission: 'pull'
      })

      expectTeamDeleted(removedTeamName)
    })

    function expectTeamDeleted (teamSlug) {
      expect(github.request).toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        {
          org,
          owner: org,
          repo: 'test',
          team_slug: teamSlug
        }
      )
    }
  })

  describe('slug identity in dry-run comparisons', () => {
    const repo = { owner: 'org', repo: 'test' }
    const team = {
      id: 42,
      slug: 'platform-engineering',
      name: 'Platform Engineering',
      permission: 'push',
      description: null,
      notification_setting: 'notifications_enabled'
    }
    let github, errors, log

    beforeEach(() => {
      errors = []
      log = { debug: jest.fn(), info: jest.fn(), error: jest.fn() }
      github = {
        paginate: jest.fn(async route => {
          if (route === github.rest.repos.listTeams) return [team]
          if (route === 'GET /orgs/{org}/organization-roles') return []
          throw new Error(`Unexpected pagination route: ${route}`)
        }),
        rest: {
          repos: { listTeams: jest.fn() },
          teams: { getByName: jest.fn(), create: jest.fn(), addOrUpdateRepoPermissionsInOrg: jest.fn() }
        },
        request: Object.assign(jest.fn().mockResolvedValue({}), {
          endpoint: jest.fn().mockReturnValue({ url: 'endpoint', body: {} })
        })
      }
    })

    function configure (entries = [{ name: team.slug, permission: 'push' }], nop = true) {
      return new Teams(nop, github, repo, entries, log, errors)
    }

    function expectNoWrites () {
      expect(github.request).not.toHaveBeenCalled()
      expect(github.rest.teams.getByName).not.toHaveBeenCalled()
      expect(github.rest.teams.create).not.toHaveBeenCalled()
      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
      expect(errors).toEqual([])
    }

    it.each([true, false])('unchanged slug config is quiet with nop=%s', async nop => {
      const plugin = configure(undefined, nop)
      expect(await plugin.sync()).toBeUndefined()
      expect(plugin.hasChanges).toBe(false)
      expectNoWrites()
    })

    it('reports exactly one permission modification and one proposed PUT, not phantom additions or deletions', async () => {
      const plugin = configure([{ name: team.slug, permission: 'maintain' }])
      const result = (await plugin.sync()).flat(Infinity)
      expect(result).toHaveLength(2)
      expect(result[0].action).toEqual({
        msg: 'Changes found',
        additions: [],
        modifications: [{ name: team.slug, permission: 'maintain' }],
        deletions: []
      })
      expect(github.request.endpoint).toHaveBeenCalledWith(
        'PUT /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        { ...repo, org: repo.owner, team_id: team.id, team_slug: team.slug, permission: 'maintain' }
      )
      expect(plugin.hasChanges).toBe(true)
      expectNoWrites()
    })

    it('applies a real permission change to the slug exactly once', async () => {
      const plugin = configure([{ name: team.slug, permission: 'maintain' }], false)
      await plugin.sync()
      expect(github.request.mock.calls).toEqual([[
        'PUT /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        { ...repo, org: repo.owner, team_id: team.id, team_slug: team.slug, permission: 'maintain' }
      ]])
      expect(github.rest.teams.getByName).not.toHaveBeenCalled()
      expect(plugin.hasChanges).toBe(true)
      expect(errors).toEqual([])
    })

    it('normalizes a copy without dropping API metadata or mutating the response', async () => {
      const snapshot = structuredClone(team)
      const found = await configure().find()
      expect(found).toEqual([{ ...team, name: team.slug }])
      expect(found[0]).not.toBe(team)
      expect(team).toEqual(snapshot)
      expect(github.paginate).toHaveBeenCalledWith(github.rest.repos.listTeams, repo)
    })

    it.each([
      { name: 'legacy', permission: 'push' },
      { slug: null, name: 'legacy', permission: null },
      { slug: '', name: 'legacy' },
      { permission: 'push' }
    ])('preserves missing/empty slug and optional fields: %j', async record => {
      github.paginate.mockResolvedValueOnce([record])
      expect(await configure().find()).toEqual([record])
    })

    it('filters security managers by their original display name before normalizing retained teams', async () => {
      const protectedTeam = { id: 99, name: 'Security Managers', slug: 'renamed-protected-team', permission: 'admin' }
      github.paginate
        .mockResolvedValueOnce([team, protectedTeam])
        .mockResolvedValueOnce([{ id: 8, name: 'Security Manager' }])
        .mockResolvedValueOnce([{ name: 'Security Managers' }])
      const plugin = configure()
      expect(await plugin.find()).toEqual([{ ...team, name: team.slug }])
      expect(plugin.securityManagerTeamIdentifiers.has('security-managers')).toBe(true)
      expect(protectedTeam.name).toBe('Security Managers')
    })

    it('retains deletion protection when security-manager discovery fails', async () => {
      github.paginate
        .mockResolvedValueOnce([team])
        .mockRejectedValueOnce({ status: 403 })
      const plugin = configure([])
      const result = (await plugin.sync()).flat(Infinity)
      expect(result[0].action.deletions).toEqual([{ ...team, name: team.slug }])
      expect(result[1].action.msg).toMatch(/Skipping deletion.*security manager team discovery failed/)
      expect(plugin.skipTeamDeletion).toBe(true)
      expectNoWrites()
    })

    it('keeps additive teams rather than proposing DELETE endpoints', async () => {
      const plugin = configure([])
      plugin.additive = true
      const result = (await plugin.sync()).flat(Infinity)
      expect(result[0].action.deletions).toEqual([{ ...team, name: team.slug }])
      expect(result[1].action.msg).toMatch(/1 deletion\(s\) suppressed/)
      expect(result.every(command => command.endpoint === '')).toBe(true)
      expectNoWrites()
    })

    it('strips include/exclude selectors before comparing an included team', async () => {
      const plugin = configure([{ name: team.slug, permission: 'push', include: ['test*'], exclude: ['private-*'] }])
      expect(await plugin.sync()).toBeUndefined()
      expect(plugin.hasChanges).toBe(false)
      expectNoWrites()
    })

    it('still proposes removal by slug when a configured team is excluded', async () => {
      const plugin = configure([{ name: team.slug, permission: 'push', exclude: ['test*'] }])
      const result = (await plugin.sync()).flat(Infinity)
      expect(result[0].action.deletions).toEqual([{ ...team, name: team.slug }])
      expect(github.request.endpoint).toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        { ...repo, org: repo.owner, team_slug: team.slug }
      )
      expectNoWrites()
    })

    it.each([undefined, null])('does not discover teams when entries are %s', async entries => {
      const plugin = new Teams(true, github, repo, entries, log, errors)
      expect(await plugin.sync()).toBeUndefined()
      expect(plugin.hasChanges).toBe(false)
      expect(github.paginate).not.toHaveBeenCalled()
    })
  })

  describe('security manager teams', () => {
    const securityManagerRoleId = any.integer()
    const securityManagerTeamName = 'security-managers'
    const securityManagerTeamId = any.integer()
    const organizationRolesRoute = 'GET /orgs/{org}/organization-roles'
    const organizationRoleTeamsRoute = 'GET /orgs/{org}/organization-roles/{role_id}/teams'
    const roleFailureStatuses = [403, 404, 422, 500]
    const repoTeams = [
      { id: securityManagerTeamId, slug: securityManagerTeamName, name: 'Security Managers', permission: 'admin' },
      { id: unchangedTeamId, slug: unchangedTeamName, permission: 'push' },
      { id: removedTeamId, slug: removedTeamName, permission: 'push' },
      { id: updatedTeamId, slug: updatedTeamName, permission: 'pull' }
    ]

    beforeEach(() => {
      github.rest.repos.listTeams.mockResolvedValue({ data: repoTeams })
    })

    function expectTeamDeleted (teamSlug) {
      expect(github.request).toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        {
          org,
          owner: org,
          repo: 'test',
          team_slug: teamSlug
        }
      )
    }

    function expectTeamNotDeleted (teamSlug) {
      expect(github.request).not.toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        {
          org,
          owner: org,
          repo: 'test',
          team_slug: teamSlug
        }
      )
    }

    function expectNoTeamsDeleted () {
      expect(github.request).not.toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        expect.any(Object)
      )
    }

    it('syncs non-security-manager teams and leaves security manager teams untouched', async () => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' },
        { name: updatedTeamName, permission: 'admin' },
        { name: addedTeamName, permission: 'pull' }
      ])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })

      when(github.rest.teams.getByName)
        .defaultResolvedValue({})
        .calledWith({ org, team_slug: addedTeamName })
        .mockResolvedValue({ data: { id: addedTeamId } })

      await plugin.sync()

      expect(github.paginate).toHaveBeenCalledWith(organizationRolesRoute, { org })
      expect(github.paginate).toHaveBeenCalledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
      expectTeamDeleted(removedTeamName)
      expectTeamNotDeleted(securityManagerTeamName)
    })

    it('leaves teams holding the "All-repository read" organization role untouched', async () => {
      const allRepoReadRoleId = any.integer()
      const allRepoReadTeamName = 'all-repo-readers'
      github.rest.repos.listTeams.mockResolvedValue({
        data: [
          { id: any.integer(), slug: allRepoReadTeamName, name: 'All Repo Readers', permission: 'pull' },
          { id: removedTeamId, slug: removedTeamName, permission: 'push' }
        ]
      })
      const plugin = configure([])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({
          roles: [
            { id: securityManagerRoleId, name: 'Security Manager' },
            { id: allRepoReadRoleId, name: 'All-repository read' },
            { id: any.integer(), name: 'CI/CD admin' }
          ]
        })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: allRepoReadRoleId })
        .mockResolvedValue({ teams: [{ slug: allRepoReadTeamName, name: 'All Repo Readers' }] })

      await plugin.sync()

      expectTeamDeleted(removedTeamName)
      expectTeamNotDeleted(allRepoReadTeamName)
    })

    it('does not add or update a security manager team even when it is listed in the config', async () => {
      const plugin = configure([
        { name: securityManagerTeamName, permission: 'pull' },
        { name: unchangedTeamName, permission: 'push' }
      ])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })

      await plugin.sync()

      expect(github.rest.teams.getByName).not.toHaveBeenCalledWith({ org, team_slug: securityManagerTeamName })
      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
      expect(github.request).not.toHaveBeenCalledWith(
        'PUT /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        expect.objectContaining({ team_slug: securityManagerTeamName })
      )
      expectTeamNotDeleted(securityManagerTeamName)
    })

    it('keeps protections for discovered teams if a later organization role lookup fails', async () => {
      const otherRoleId = securityManagerRoleId + 1
      const plugin = configure([
        { name: securityManagerTeamName, permission: 'pull' },
        { name: updatedTeamName, permission: 'admin' }
      ])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({
          roles: [
            { id: securityManagerRoleId, name: 'Security Manager' },
            { id: otherRoleId, name: 'All-repository read' }
          ]
        })
      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })
      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: otherRoleId })
        .mockRejectedValue({ status: 403 })

      await plugin.sync()

      const put = 'PUT /orgs/:owner/teams/:team_slug/repos/:owner/:repo'
      expect(github.request).not.toHaveBeenCalledWith(put, expect.objectContaining({ team_slug: securityManagerTeamName }))
      expect(github.request).toHaveBeenCalledWith(put, expect.objectContaining({ team_slug: updatedTeamName }))
      expectNoTeamsDeleted()
    })

    it('looks up organization roles and their teams once across repos sharing the github client', async () => {
      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })
      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })

      const config = [
        { name: unchangedTeamName, permission: 'push' },
        { name: removedTeamName, permission: 'push' },
        { name: updatedTeamName, permission: 'pull' }
      ]
      const log = { debug: jest.fn(), error: console.error }
      const plugins = ['test', 'other'].map(repo => new Teams(undefined, github, { owner: org, repo }, config, log, []))

      await Promise.all(plugins.map(plugin => plugin.sync()))

      const lookups = route => github.paginate.mock.calls.filter(call => call[0] === route)
      expect(lookups(organizationRolesRoute)).toHaveLength(1)
      expect(lookups(organizationRoleTeamsRoute)).toHaveLength(1)
      expectNoTeamsDeleted()
    })

    it('retries the organization role lookup for the next repo after it fails', async () => {
      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockRejectedValueOnce({ status: 500 })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })
      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })

      const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      const config = [{ name: unchangedTeamName, permission: 'push' }, { name: updatedTeamName, permission: 'pull' }]
      const first = new Teams(undefined, github, { owner: org, repo: 'test' }, config, log, [])
      const second = new Teams(undefined, github, { owner: org, repo: 'other' }, config, log, [])

      await first.sync()
      expectNoTeamsDeleted()

      await second.sync()
      expect(github.paginate.mock.calls.filter(call => call[0] === organizationRolesRoute)).toHaveLength(2)
      expect(github.request).toHaveBeenCalledWith(
        'DELETE /orgs/:owner/teams/:team_slug/repos/:owner/:repo',
        { org, owner: org, repo: 'other', team_slug: removedTeamName }
      )
      expectTeamNotDeleted(securityManagerTeamName)
    })

    it('emits an INFO nop command instead of managing a configured security manager team in nop mode', async () => {
      const log = { debug: jest.fn(), error: jest.fn(), warn: jest.fn() }
      const plugin = new Teams(true, github, { owner: org, repo: 'test' }, [
        { name: securityManagerTeamName, permission: 'pull' }
      ], log, [])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ slug: securityManagerTeamName, name: 'Security Managers' }] })

      const result = await plugin.sync()

      expect(Array.isArray(result)).toBe(true)
      const flattened = result.flat(Infinity)
      expect(flattened.some(c => c && c.type === 'INFO' && /security manager team/i.test(JSON.stringify(c)))).toBe(true)
      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
    })

    it.each(roleFailureStatuses)('skips deletions when organization role lookup fails with %s', async status => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' }
      ])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockRejectedValue({ status })

      await plugin.sync()

      expectNoTeamsDeleted()
    })

    it.each(roleFailureStatuses)('skips deletions when organization role team lookup fails with %s', async status => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' }
      ])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, slug: 'security_manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockRejectedValue({ status })

      await plugin.sync()

      expectNoTeamsDeleted()
    })

    it('emits an INFO nop command when skipping deletion in nop mode after discovery failure', async () => {
      const log = { debug: jest.fn(), error: jest.fn(), warn: jest.fn() }
      const plugin = new Teams(true, github, { owner: org, repo: 'test' }, [
        { name: unchangedTeamName, permission: 'push' }
      ], log, [])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockRejectedValue({ status: 500 })

      const result = await plugin.sync()

      expect(Array.isArray(result)).toBe(true)
      const flattened = result.flat(Infinity)
      expect(flattened.some(c => c && c.type === 'INFO' && /security manager team discovery failed/i.test(JSON.stringify(c)))).toBe(true)
      expectNoTeamsDeleted()
    })

    it('matches configured team names to existing slugs without add or remove churn', async () => {
      const formattedTeamName = 'Platform & Security!'

      github.rest.repos.listTeams.mockResolvedValue({
        data: [{ id: unchangedTeamId, slug: 'platform-security', name: formattedTeamName, permission: 'push' }]
      })

      const plugin = configure([
        { name: formattedTeamName, permission: 'push' }
      ])

      await plugin.sync()

      expect(github.rest.teams.getByName).not.toHaveBeenCalled()
      expectNoTeamsDeleted()
    })

    it('matches security manager team names against repository team slugs', async () => {
      github.rest.repos.listTeams.mockResolvedValue({
        data: [{ id: securityManagerTeamId, slug: securityManagerTeamName, permission: 'admin' }]
      })

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, name: 'Security Manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockResolvedValue({ teams: [{ name: 'Security Managers' }] })

      const plugin = configure([])

      await expect(plugin.find()).resolves.toEqual([])
    })

    it('uses normalized team slugs when adding configured team names', async () => {
      const formattedTeamName = 'Platform & Security!'

      github.rest.repos.listTeams.mockResolvedValue({ data: [] })

      when(github.rest.teams.getByName)
        .calledWith({ org, team_slug: 'platform-security' })
        .mockResolvedValue({ data: { id: addedTeamId, slug: 'platform-security' } })

      const plugin = configure([
        { name: formattedTeamName, permission: 'pull' }
      ])

      await plugin.sync()

      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).toHaveBeenCalledWith({
        org,
        team_id: addedTeamId,
        team_slug: 'platform-security',
        owner: org,
        repo: 'test',
        permission: 'pull'
      })
    })

    it('returns normalized teams when the security manager role is absent', async () => {
      const plugin = configure([])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: any.integer(), name: 'compliance_manager' }] })

      await expect(plugin.find()).resolves.toEqual(repoTeams.map(team => ({ ...team, name: team.slug })))
      expect(github.paginate).not.toHaveBeenCalledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
    })

    it('returns normalized teams when organization role team lookup fails', async () => {
      const plugin = configure([])

      when(github.paginate)
        .calledWith(organizationRolesRoute, { org })
        .mockResolvedValue({ roles: [{ id: securityManagerRoleId, slug: 'security_manager' }] })

      when(github.paginate)
        .calledWith(organizationRoleTeamsRoute, { org, role_id: securityManagerRoleId })
        .mockRejectedValue({ status: 500 })

      await expect(plugin.find()).resolves.toEqual(repoTeams.map(team => ({ ...team, name: team.slug })))
    })
  })

  describe('filtering teams by include/exclude', () => {
    beforeEach(() => {
      github.rest.repos.listTeams.mockResolvedValue({ data: [] })
    })

    it('does not add a team when the repo matches an exclude glob', async () => {
      const plugin = configure([
        { name: addedTeamName, permission: 'pull', exclude: ['test*'] }
      ])

      await plugin.sync()

      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
    })

    it('does not add a team when the repo is not in an include glob', async () => {
      const plugin = configure([
        { name: addedTeamName, permission: 'pull', include: ['other-*'] }
      ])

      await plugin.sync()

      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
    })

    it('adds a team when the repo matches an include glob', async () => {
      when(github.rest.teams.getByName)
        .calledWith({ org, team_slug: addedTeamName })
        .mockResolvedValue({ data: { id: addedTeamId } })

      const plugin = configure([
        { name: addedTeamName, permission: 'pull', include: ['test*'] }
      ])

      await plugin.sync()

      expect(github.rest.teams.addOrUpdateRepoPermissionsInOrg).toHaveBeenCalledWith({
        org,
        team_id: addedTeamId,
        team_slug: addedTeamName,
        owner: org,
        repo: 'test',
        permission: 'pull'
      })
    })
  })

  describe('external_group linking', () => {
    const externalGroupName = 'Engineering - Expert Services'
    const externalGroupId = 42

    beforeEach(() => {
      // request: default to no-current-link (404) so PATCH fires; override per-test as needed.
      github.request = jest.fn().mockImplementation((endpoint) => {
        if (typeof endpoint === 'string' && endpoint.startsWith('GET /orgs/{org}/teams/')) {
          const err = new Error('not found')
          err.status = 404
          return Promise.reject(err)
        }
        return Promise.resolve({ data: {} })
      })
      github.request.endpoint = jest.fn().mockReturnValue({ url: 'endpoint-stub', body: {} })

      // paginate: route the external-groups list call to a single page; keep
      // the original implementation for other paginated endpoints. The real
      // production code passes a map-function (3rd arg) that extracts the
      // `groups` array from each page response -- we mimic the same response
      // shape so that mapFn gets exercised.
      const externalGroupsResponse = {
        data: {
          total_count: 2,
          groups: [
            { group_id: externalGroupId, group_name: externalGroupName },
            { group_id: 99, group_name: 'Some Other Group' }
          ]
        }
      }
      github.paginate = jest.fn().mockImplementation(async (fetchOrEndpoint, params, mapFn) => {
        if (fetchOrEndpoint === 'GET /orgs/{org}/external-groups') {
          if (typeof mapFn === 'function') {
            return mapFn(externalGroupsResponse)
          }
          return externalGroupsResponse.data.groups
        }
        if (typeof fetchOrEndpoint === 'function') {
          const response = await fetchOrEndpoint()
          return response.data
        }
        return []
      })
    })

    it('looks up the group id by name and PATCHes the team link', async () => {
      when(github.rest.teams.getByName)
        .defaultResolvedValue({})
        .calledWith({ org, team_slug: addedTeamName })
        .mockResolvedValue({ data: { id: addedTeamId } })

      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' },
        { name: addedTeamName, permission: 'pull', external_group: externalGroupName }
      ])

      await plugin.sync()

      expect(github.paginate).toHaveBeenCalledWith(
        'GET /orgs/{org}/external-groups',
        { org, per_page: 100 },
        expect.any(Function)
      )
      expect(github.request).toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        { org, team_slug: addedTeamName, group_id: externalGroupId }
      )
      expect(plugin.hasChanges).toBe(true)
    })

    it('normalizes a display-name team to its slug when linking the external group', async () => {
      // Regression: syncExternalGroup previously used the raw config name as
      // team_slug, so a display name like "Platform & Security!" 404'd against
      // the external-groups endpoints. It must be normalized to "platform-security".
      const displayName = 'Platform & Security!'
      const expectedSlug = 'platform-security'

      when(github.rest.teams.getByName)
        .defaultResolvedValue({})
        .calledWith({ org, team_slug: expectedSlug })
        .mockResolvedValue({ data: { id: addedTeamId } })

      const plugin = configure([
        { name: displayName, permission: 'pull', external_group: externalGroupName }
      ])

      await plugin.sync()

      // Idempotency GET and the PATCH must both target the normalized slug.
      expect(github.request).toHaveBeenCalledWith(
        'GET /orgs/{org}/teams/{team_slug}/external-groups',
        { org, team_slug: expectedSlug }
      )
      expect(github.request).toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        { org, team_slug: expectedSlug, group_id: externalGroupId }
      )
    })

    it('skips the PATCH when the team is already linked to the same group', async () => {
      github.request = jest.fn().mockImplementation((endpoint, params) => {
        if (endpoint === 'GET /orgs/{org}/teams/{team_slug}/external-groups') {
          return Promise.resolve({ data: { groups: [{ group_id: externalGroupId, group_name: externalGroupName }] } })
        }
        return Promise.resolve({ data: {} })
      })
      github.request.endpoint = jest.fn().mockReturnValue({ url: 'endpoint-stub', body: {} })

      const plugin = configure([
        { name: unchangedTeamName, permission: 'push', external_group: externalGroupName }
      ])

      await plugin.sync()

      expect(github.request).toHaveBeenCalledWith(
        'GET /orgs/{org}/teams/{team_slug}/external-groups',
        { org, team_slug: unchangedTeamName }
      )
      expect(github.request).not.toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        expect.anything()
      )
    })

    it('logs a warning (not an error) and skips when the external group name is not found', async () => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push', external_group: 'Nonexistent Group' }
      ])

      await plugin.sync()

      expect(github.request).not.toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        expect.anything()
      )
      // Non-fatal: should not push onto the errors array
      expect(plugin.errors.some(e => /Nonexistent Group/.test(JSON.stringify(e)))).toBe(false)
    })

    it('in nop mode, emits a WARNING NopCommand when the external group is not found (so it appears in the PR check_run without failing it)', async () => {
      const log = { debug: jest.fn(), error: console.error, warn: console.warn }
      const errors = []
      const Teams = require('../../../../lib/plugins/teams')
      const plugin = new Teams(true, github, { owner: org, repo: 'test' }, [
        { name: unchangedTeamName, permission: 'push', external_group: 'Nonexistent Group' }
      ], log, errors)

      const result = await plugin.sync()

      expect(Array.isArray(result)).toBe(true)
      const warningCmd = result.find(c => c && c.type === 'WARNING' && /Nonexistent Group/.test(JSON.stringify(c)))
      expect(warningCmd).toBeDefined()
      expect(result.some(c => c && c.type === 'ERROR')).toBe(false)
      expect(github.request).not.toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        expect.anything()
      )
    })

    it('paginates the external-groups list only once per org across multiple syncs sharing the github client', async () => {
      when(github.rest.teams.getByName)
        .defaultResolvedValue({})
        .calledWith({ org, team_slug: addedTeamName })
        .mockResolvedValue({ data: { id: addedTeamId } })

      const plugin1 = configure([
        { name: unchangedTeamName, permission: 'push', external_group: externalGroupName }
      ])
      const plugin2 = configure([
        { name: addedTeamName, permission: 'pull', external_group: externalGroupName }
      ])

      await plugin1.sync()
      await plugin2.sync()

      const listCalls = github.paginate.mock.calls.filter(c => c[0] === 'GET /orgs/{org}/external-groups')
      expect(listCalls).toHaveLength(1)
    })

    it('does not call the external-groups list endpoint when no entry uses external_group', async () => {
      const plugin = configure([
        { name: unchangedTeamName, permission: 'push' }
      ])

      await plugin.sync()

      const listCalls = github.paginate.mock.calls.filter(c => c[0] === 'GET /orgs/{org}/external-groups')
      expect(listCalls).toHaveLength(0)
    })

    it('in nop mode, emits a NopCommand and makes no PATCH', async () => {
      const log = { debug: jest.fn(), error: console.error }
      const errors = []
      const Teams = require('../../../../lib/plugins/teams')
      const plugin = new Teams(true, github, { owner: org, repo: 'test' }, [
        { name: unchangedTeamName, permission: 'push', external_group: externalGroupName }
      ], log, errors)

      const result = await plugin.sync()

      expect(Array.isArray(result)).toBe(true)
      expect(result.some(c => /external group/.test(c.action) || /external group/.test(JSON.stringify(c)))).toBe(true)
      // In nop mode no real linkage should be performed -- neither the
      // idempotency GET nor the PATCH should hit the team-external-groups
      // endpoint.
      expect(github.request).not.toHaveBeenCalledWith(
        'PATCH /orgs/{org}/teams/{team_slug}/external-groups',
        expect.anything()
      )
      expect(github.request).not.toHaveBeenCalledWith(
        'GET /orgs/{org}/teams/{team_slug}/external-groups',
        expect.anything()
      )
    })
  })

  describe('nop mode with a delayed lookup', () => {
    it('includes an addition whose team lookup resolves after a delay and makes no writes', async () => {
      const repo = { owner: 'org', repo: 'test' }
      const log = { debug: jest.fn(), info: jest.fn(), error: jest.fn() }
      const errors = []
      const gh = {
        paginate: jest.fn(async route => {
          if (route === gh.rest.repos.listTeams) return []
          if (route === 'GET /orgs/{org}/organization-roles') return []
          throw new Error(`Unexpected pagination route: ${route}`)
        }),
        rest: {
          repos: { listTeams: jest.fn() },
          teams: {
            getByName: jest.fn(() => new Promise(resolve => setTimeout(() => resolve({ data: { id: 7, slug: 'late' } }), 50))),
            create: jest.fn(),
            addOrUpdateRepoPermissionsInOrg: Object.assign(jest.fn(), { endpoint: jest.fn().mockReturnValue({ url: 'endpoint', body: {} }) })
          }
        },
        request: Object.assign(jest.fn(), { endpoint: jest.fn().mockReturnValue({ url: 'endpoint', body: {} }) })
      }
      const plugin = new Teams(true, gh, repo, [{ name: 'late', permission: 'push' }], log, errors)

      const result = (await plugin.sync()).flat(Infinity)

      expect(result).toHaveLength(2)
      expect(result[1].action.msg).toBe('Add Teams to Repo')
      expect(gh.rest.teams.addOrUpdateRepoPermissionsInOrg).not.toHaveBeenCalled()
      expect(gh.rest.teams.create).not.toHaveBeenCalled()
      expect(gh.request).not.toHaveBeenCalled()
      expect(errors).toEqual([])
    })
  })
})
