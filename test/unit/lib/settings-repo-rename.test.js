const Settings = require('../../../lib/settings')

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

    expect(repo).toEqual(expect.objectContaining({ renamed: true, newName: 'new-repo' }))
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

  it('skips invalid renamed repos in syncSelectedRepos and fails the run', async () => {
    context.octokit.rest.repos.get.mockRejectedValue(notFound())
    jest.spyOn(Settings.prototype, 'getSubOrgConfigs').mockResolvedValue({})
    jest.spyOn(Settings.prototype, 'syncOrgLevelRulesets').mockResolvedValue()
    jest.spyOn(Settings.prototype, 'loadConfigs').mockResolvedValue()
    const updateRepos = jest.spyOn(Settings.prototype, 'updateRepos').mockResolvedValue()
    const syncApps = jest.spyOn(Settings.prototype, 'syncAppInstallations').mockResolvedValue()
    let finished
    jest.spyOn(Settings.prototype, 'handleResults').mockImplementation(async function () { finished = this })

    const other = { owner, repo: 'other' }
    await Settings.syncSelectedRepos(true, context, [renamed(), other], [], { restrictedRepos: {} }, 'head', {}, 'main')

    expect(updateRepos).toHaveBeenCalledTimes(1)
    expect(updateRepos).toHaveBeenCalledWith(other)
    expect(syncApps).toHaveBeenCalledWith(expect.objectContaining({ changedRepos: [other] }))
    expect(finished.errors).toEqual([expect.objectContaining({ repo: 'new-repo' })])
  })
})
