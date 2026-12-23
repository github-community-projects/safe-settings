const Settings = require('../../../lib/settings')
const AppOctokitClient = require('../../../lib/appOctokitClient')
const RepoSelector = require('../../../lib/repoSelector')

describe('Repo config file renames in NOP (issue #1141)', () => {
  const owner = 'test-org'
  const renamed = () => ({ owner, repo: 'new-repo', previousRepo: 'old-repo', fileRenamed: true })
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 })
  let context
  let repoConfig

  function build (nop = true) {
    return new Settings(nop, context, { owner, repo: 'admin' }, { restrictedRepos: {} }, 'head')
  }

  beforeEach(() => {
    repoConfig = { repository: { name: 'new-repo' } }
    context = {
      payload: { installation: { id: 123 } },
      repo: () => ({ owner, repo: 'admin' }),
      octokit: {
        rest: {
          repos: { get: jest.fn().mockResolvedValue({ data: { name: 'new-repo' } }) }
        }
      },
      log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    }
    jest.spyOn(Settings.prototype, 'getRepoConfigs').mockImplementation(async repo => ({ [`${repo.repo}.yml`]: repoConfig }))
  })

  afterEach(() => jest.restoreAllMocks())

  it('fails when the renamed file targets a repository that does not exist', async () => {
    context.octokit.rest.repos.get.mockRejectedValue(notFound())
    const settings = build()

    expect(await settings.validateRenamedRepoConfig(renamed())).toBe(false)
    expect(settings.errors).toHaveLength(1)
    expect(settings.errors[0].msg).toMatch(/repos\/old-repo\.yml was renamed to .*repos\/new-repo\.yml, but repository 'new-repo' does not exist/)
    expect(settings.errors[0].msg).toMatch(/keep .*repos\/old-repo\.yml and set repository\.name/)
    expect(settings.results).toEqual([expect.objectContaining({ type: 'ERROR', repo: 'new-repo' })])
  })

  it('fails when repository.name does not match the new filename', async () => {
    repoConfig = { repository: { name: 'old-repo' } }
    const settings = build()

    expect(await settings.validateRenamedRepoConfig(renamed())).toBe(false)
    expect(settings.errors[0].msg).toMatch(/repository\.name 'old-repo' does not match the new filename/)
    expect(context.octokit.rest.repos.get).not.toHaveBeenCalled()
  })

  it('fails when the new name only resolves through a GitHub rename redirect', async () => {
    context.octokit.rest.repos.get.mockResolvedValue({ data: { name: 'some-other-repo' } })
    const settings = build()

    expect(await settings.validateRenamedRepoConfig(renamed())).toBe(false)
    expect(settings.errors[0].msg).toMatch(/does not exist/)
  })

  it.each([
    ['matches the new filename', { repository: { name: 'New-Repo' } }],
    ['is missing', { repository: { description: 'x' } }]
  ])('accepts the rename when repository.name %s and the repository exists', async (_, config) => {
    repoConfig = config
    const settings = build()

    expect(await settings.validateRenamedRepoConfig(renamed())).toBe(true)
    expect(context.octokit.rest.repos.get).toHaveBeenCalledWith({ owner, repo: 'new-repo' })
    expect(settings.errors).toEqual([])
  })

  it('propagates unexpected lookup failures', async () => {
    context.octokit.rest.repos.get.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))

    await expect(build().validateRenamedRepoConfig(renamed())).rejects.toThrow('boom')
  })

  it('does not validate outside NOP or for files that were not renamed', async () => {
    expect(await build(false).validateRenamedRepoConfig(renamed())).toBe(true)
    expect(await build().validateRenamedRepoConfig({ owner, repo: 'new-repo' })).toBe(true)
    expect(Settings.prototype.getRepoConfigs).not.toHaveBeenCalled()
  })

  it('reports the supported rename (same filename, new repository.name) as info', () => {
    const settings = build()
    const repo = { owner, repo: 'old-repo' }
    settings.repoConfigs = { 'old-repo.yml': { repository: { name: 'new-repo' } } }

    settings.reportRepoRenameIntent(repo)

    expect(repo).toEqual({ owner, repo: 'old-repo' })
    expect(settings.results).toEqual([expect.objectContaining({
      type: 'INFO',
      repo: 'old-repo',
      action: expect.objectContaining({ msg: 'Repo rename: old-repo -> new-repo', additions: null })
    })])
    expect(settings.errors).toEqual([])
  })

  it.each([
    ['name matches the filename', { repository: { name: 'old-repo' } }],
    ['name is missing', { repository: {} }]
  ])('does not report a rename when %s', (_, config) => {
    const settings = build()
    settings.repoConfigs = { 'old-repo.yml': config }

    settings.reportRepoRenameIntent({ owner, repo: 'old-repo' })

    expect(settings.results).toEqual([])
  })

  it.each([
    ['no valid changes remain', [], []],
    ['a valid repo remains', [{ owner, repo: 'other' }], []],
    ['a changed suborg remains', [], [{ name: 'team.yml' }]]
  ])('skips invalid renamed repos in syncSelectedRepos when %s', async (_, validRepos, subOrgs) => {
    context.octokit.rest.repos.get.mockRejectedValue(notFound())
    jest.spyOn(Settings.prototype, 'getSubOrgConfigs').mockResolvedValue({})
    jest.spyOn(Settings.prototype, 'syncOrgLevelRulesets').mockResolvedValue()
    jest.spyOn(Settings.prototype, 'loadConfigs').mockResolvedValue()
    jest.spyOn(Settings.prototype, 'getReposRemovedFromSubOrgTargeting').mockResolvedValue({ repos: [], previousPluginSections: [] })
    jest.spyOn(Settings.prototype, 'eachRepositoryRepos').mockResolvedValue([])
    const updateRepos = jest.spyOn(Settings.prototype, 'updateRepos').mockResolvedValue()
    const syncApps = jest.spyOn(Settings.prototype, 'syncAppInstallations').mockResolvedValue()
    let finished
    jest.spyOn(Settings.prototype, 'handleResults').mockImplementation(async function () { finished = this })

    await Settings.syncSelectedRepos(true, context, [renamed(), ...validRepos], subOrgs, { restrictedRepos: {} }, 'head', {}, 'main')

    expect(updateRepos).toHaveBeenCalledTimes(validRepos.length)
    for (const repo of validRepos) expect(updateRepos).toHaveBeenCalledWith(repo)
    if (validRepos.length > 0 || subOrgs.length > 0) {
      expect(syncApps).toHaveBeenCalledTimes(1)
      expect(syncApps).toHaveBeenCalledWith(expect.objectContaining({ changedRepos: validRepos, changedSubOrgs: subOrgs }))
    } else {
      expect(syncApps).not.toHaveBeenCalled()
    }
    expect(finished.errors).toEqual([expect.objectContaining({ repo: 'new-repo' })])
  })

  it('blocks direct repository processing for both names of a rejected rename', async () => {
    repoConfig = { repository: { name: 'old-repo' } }
    const settings = build()
    await settings.filterInvalidRenamedRepoConfigs([renamed()])
    const getSubOrgConfigs = jest.spyOn(settings, 'getSubOrgConfigs')
    Settings.prototype.getRepoConfigs.mockClear()

    await settings.updateRepos({ owner, repo: 'NEW-REPO' })
    await settings.updateRepos({ owner, repo: 'OLD-REPO' })

    expect(getSubOrgConfigs).not.toHaveBeenCalled()
    expect(Settings.prototype.getRepoConfigs).not.toHaveBeenCalled()
    expect(settings.results).toEqual([expect.objectContaining({ type: 'ERROR', repo: 'new-repo' })])
  })

  describe('mixed PRs with a rejected rename', () => {
    let updateRepos
    let finished
    const app = { app_slug: 'managed-app' }
    const currentSuborg = { suborgrepos: ['NEW-REPO', 'valid-repo'], app_installations: [app] }

    beforeEach(() => {
      repoConfig = { repository: { name: 'old-repo' } }
      context.appGithub = {}
      context.enterpriseSlug = 'enterprise'
      context.octokit.paginate = jest.fn().mockResolvedValue(
        ['OLD-REPO', 'NEW-REPO', 'valid-repo'].map(name => ({ owner: { login: owner }, name }))
      )
      jest.spyOn(Settings.prototype, 'loadConfigs').mockImplementation(async function () {
        this.subOrgConfigs = { team: currentSuborg }
        this.repoConfigs = {
          'new-repo.yml': { ...repoConfig, app_installations: [{ app_slug: 'rejected-only-app' }] },
          'valid-repo.yml': { app_installations: [app] }
        }
      })
      jest.spyOn(Settings.prototype, 'getSubOrgConfigs').mockResolvedValue({ team: currentSuborg })
      jest.spyOn(Settings.prototype, 'syncOrgLevelRulesets').mockResolvedValue()
      updateRepos = jest.spyOn(Settings.prototype, 'updateRepos').mockResolvedValue()
      jest.spyOn(Settings.prototype, 'handleResults').mockImplementation(async function () { finished = this })
      jest.spyOn(AppOctokitClient.prototype, 'listOrgInstallations').mockResolvedValue([
        { ...app, id: 1, repository_selection: 'selected' }
      ])
      jest.spyOn(AppOctokitClient.prototype, 'listInstallationRepos').mockResolvedValue([
        { name: 'OLD-REPO' }, { name: 'removed-valid' }
      ])
      jest.spyOn(RepoSelector.prototype, 'resolve').mockImplementation(async criteria => new Set(criteria.names))
    })

    const expectOnlyValidChanges = () => {
      const processed = updateRepos.mock.calls.map(([repo]) => repo.repo)
      expect(processed).not.toContain('OLD-REPO')
      expect(processed).not.toContain('NEW-REPO')
      expect(updateRepos).toHaveBeenCalledWith({ owner, repo: 'valid-repo' }, undefined)
      expect(finished.errors).toEqual([expect.objectContaining({ repo: 'new-repo' })])
      expect(finished.results.filter(result => result.plugin === 'app_installations')).toEqual([
        expect.objectContaining({
          action: expect.objectContaining({ additions: ['valid-repo'], deletions: ['removed-valid'] })
        })
      ])
    }

    it('does not start full app reconciliation when only a rejected repo declares an app', async () => {
      delete context.enterpriseSlug
      jest.spyOn(Settings.prototype, 'updateOrg').mockResolvedValue()
      Settings.prototype.loadConfigs.mockImplementation(async function () {
        this.subOrgConfigs = {}
        this.repoConfigs = {
          'NEW-REPO.yaml': { app_installations: [{ app_slug: 'rejected-only-app' }] }
        }
      })

      await Settings.syncAll(true, context, context.repo(), { restrictedRepos: {} }, 'head', {}, { repos: [renamed()] })

      expect(finished.errors).toEqual([expect.objectContaining({ repo: 'new-repo' })])
      expect(finished.results.some(result => result.plugin === 'app_installations')).toBe(false)
    })

    it('reconciles an eligible repo app even when another repo rename is rejected', async () => {
      jest.spyOn(Settings.prototype, 'updateOrg').mockResolvedValue()
      Settings.prototype.loadConfigs.mockImplementation(async function () {
        this.subOrgConfigs = {}
        this.repoConfigs = {
          'new-repo.yml': { app_installations: [{ app_slug: 'rejected-only-app' }] },
          'valid-repo.yml': { app_installations: [app] }
        }
      })

      await Settings.syncAll(true, context, context.repo(), { restrictedRepos: {} }, 'head', {}, { repos: [renamed()] })

      expect(updateRepos).toHaveBeenCalledTimes(1)
      expectOnlyValidChanges()
    })

    it('validates before suborg removals and excludes rejected targets from suborg traversal and app deltas', async () => {
      const removals = jest.spyOn(Settings.prototype, 'getReposRemovedFromSubOrgTargeting').mockImplementation(async function () {
        expect(this.errors).toEqual([expect.objectContaining({ repo: 'new-repo' })])
        return { repos: ['OLD-REPO', 'NEW-REPO', 'removed-valid'], previousPluginSections: [] }
      })
      jest.spyOn(Settings.prototype, 'loadYamlFromRef').mockResolvedValue({
        suborgrepos: ['OLD-REPO', 'removed-valid'], app_installations: [app]
      })

      await Settings.syncSelectedRepos(true, context, [renamed()], [{ repo: 'team', path: '.github/suborgs/team.yml' }],
        { restrictedRepos: {} }, 'head', {}, 'main')

      expect(removals).toHaveBeenCalledTimes(1)
      expect(updateRepos).toHaveBeenCalledTimes(2)
      expect(updateRepos).toHaveBeenCalledWith({ owner, repo: 'removed-valid' })
      expectOnlyValidChanges()
    })
  })
})
