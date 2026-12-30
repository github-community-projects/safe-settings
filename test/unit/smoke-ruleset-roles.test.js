const fs = require('fs')
const vm = require('vm')
const yaml = require('js-yaml')

const source = fs.readFileSync(require.resolve('../../smoke-test'), 'utf8')
const phaseSource = source.slice(
  source.indexOf('function buildNameResolutionRuleset ('),
  source.indexOf('// ─── App installation config builders')
)

describe('ruleset bypass-role smoke coverage', () => {
  let phase, check, waitForCheckRun, safeMerge, deleteBranch, createOrUpdateFile, getRepoRulesetDetails

  beforeEach(() => {
    check = jest.fn(condition => Boolean(condition))
    waitForCheckRun = jest.fn(async (_owner, _repo, sha) => {
      const name = sha.replace('smoke-test-phase16c-', '')
      if (['read', 'triage'].includes(name)) {
        return {
          conclusion: 'failure',
          output: { summary: `RepositoryRole '${name}' cannot bypass a ruleset. Use 'write', 'maintain', 'admin', or a custom repository role.` }
        }
      }
      return { conclusion: 'success' }
    })
    safeMerge = jest.fn().mockResolvedValue(true)
    deleteBranch = jest.fn().mockResolvedValue(undefined)
    createOrUpdateFile = jest.fn().mockResolvedValue(undefined)
    getRepoRulesetDetails = jest.fn()
      .mockResolvedValueOnce({
        bypass_actors: [
          { actor_type: 'Team', actor_id: 42 },
          { actor_type: 'RepositoryRole', actor_id: 2 },
          { actor_type: 'RepositoryRole', actor_id: 4, bypass_mode: 'pull_request' },
          { actor_type: 'RepositoryRole', actor_id: 123 }
        ],
        rules: [{ type: 'pull_request', parameters: { required_reviewers: [{ reviewer: { id: 42 } }] } }]
      })
      .mockResolvedValue({
        bypass_actors: [
          { actor_type: 'Team', actor_id: 42 },
          { actor_type: 'RepositoryRole', actor_id: 5 },
          { actor_type: 'RepositoryRole', actor_id: 4, bypass_mode: 'pull_request' },
          { actor_type: 'RepositoryRole', actor_id: 123 }
        ]
      })
    phase = vm.runInNewContext(`${phaseSource}\nphase16RulesetNameResolution`, {
      ORG: 'test-org',
      ADMIN_REPO: 'admin',
      CONFIG_PATH: '.github',
      SMOKE_NR_TEAM: 'smoke-team',
      SMOKE_NR_ROLE: 'smoke-role',
      REPO_TEST_YML: 'repository:\n  name: test\nrulesets:\n',
      WEBHOOK_SETTLE_MS: 0,
      process: { env: {} },
      logPhase: jest.fn(),
      log: jest.fn(),
      logFail: jest.fn(),
      assert: check,
      getDefaultBranch: jest.fn().mockResolvedValue('main'),
      ensureTeam: jest.fn().mockResolvedValue({ id: 42 }),
      createCustomRepositoryRole: jest.fn().mockResolvedValue({ id: 123 }),
      deleteBranch,
      createBranch: jest.fn().mockResolvedValue(undefined),
      createOrUpdateFile,
      createPR: jest.fn(async (_owner, _repo, _title, branch) => ({ number: branch, head: { sha: branch } })),
      sleep: jest.fn().mockResolvedValue(undefined),
      waitForCheckRun,
      safeMerge,
      poll: async callback => callback(),
      getRepoRuleset: jest.fn().mockResolvedValue({ id: 7 }),
      getRepoRulesetDetails
    })
  })

  const failedAssertions = check => check.mock.calls.filter(([condition]) => !condition).map(([, message]) => message)

  it('exercises valid role IDs and rejects each invalid role without merging it', async () => {
    await phase()

    expect(failedAssertions(check)).toEqual([])
    const configs = createOrUpdateFile.mock.calls.map(call => yaml.load(call[3]).rulesets[0])
    expect(configs[0].bypass_actors.map(actor => actor.name)).toEqual(['smoke-team', 'maintain', 'write', 'smoke-role'])
    expect(configs[1].bypass_actors.map(actor => actor.name)).toEqual(['smoke-team', 'admin', 'write', 'smoke-role'])
    expect(configs.slice(2).map(config => config.bypass_actors)).toEqual([
      [{ name: 'read', actor_type: 'RepositoryRole', bypass_mode: 'always' }],
      [{ name: 'triage', actor_type: 'RepositoryRole', bypass_mode: 'always' }]
    ])
    expect(safeMerge.mock.calls.map(call => call[2])).toEqual(['smoke-test-phase16a', 'smoke-test-phase16b'])
    for (const name of ['read', 'triage']) {
      expect(waitForCheckRun).toHaveBeenCalledWith('test-org', 'admin', `smoke-test-phase16c-${name}`)
      expect(deleteBranch).toHaveBeenCalledWith('test-org', 'admin', `smoke-test-phase16c-${name}`)
    }
  })

  it('detects the old maintain/write IDs', async () => {
    const details = await getRepoRulesetDetails()
    getRepoRulesetDetails.mockReset().mockResolvedValueOnce({
      ...details,
      bypass_actors: details.bypass_actors.map(actor => ({
        ...actor,
        actor_id: actor.actor_id === 2 ? 4 : actor.actor_id === 4 ? 3 : actor.actor_id
      }))
    }).mockResolvedValue({ bypass_actors: [] })

    await phase()

    expect(failedAssertions(check)).toEqual(expect.arrayContaining([
      '16a: built-in role "maintain" resolved to actor_id 2',
      '16a: built-in role "write" resolved to actor_id 4 with pull_request bypass'
    ]))
  })

  it.each([
    ['missing check', null],
    ['accepted role', { conclusion: 'success' }],
    ['unrelated failure', { conclusion: 'failure', output: { summary: 'API error' } }]
  ])('detects %s instead of an explicit role rejection', async (_label, result) => {
    waitForCheckRun.mockImplementation(async (_owner, _repo, sha) =>
      sha.includes('phase16c') ? result : { conclusion: 'success' })

    await phase()

    expect(failedAssertions(check).some(message => message.startsWith('16c:'))).toBe(true)
    expect(safeMerge).toHaveBeenCalledTimes(2)
  })

  it.each([
    [2, '16b: ruleset modified by name — maintain(2) replaced with admin(5)'],
    [123, '16b: write(4) bypass actor preserved across modification']
  ])('detects an invalid modified ruleset with actor %s', async (actorId, message) => {
    const details = await getRepoRulesetDetails()
    getRepoRulesetDetails.mockReset().mockResolvedValueOnce(details).mockResolvedValue({
      bypass_actors: [
        { actor_type: 'RepositoryRole', actor_id: 5 },
        { actor_type: 'RepositoryRole', actor_id: actorId }
      ]
    })

    await phase()

    expect(failedAssertions(check)).toContain(message)
  })

  it('accepts the role rejection from check-run text', async () => {
    const original = waitForCheckRun.getMockImplementation()
    waitForCheckRun.mockImplementation(async (...args) => {
      const result = await original(...args)
      if (result.output) result.output = { text: result.output.summary }
      return result
    })

    await phase()

    expect(failedAssertions(check)).toEqual([])
  })

  it('cleans up the invalid branch when check polling throws', async () => {
    waitForCheckRun.mockImplementation(async (_owner, _repo, sha) => {
      if (sha.includes('phase16c')) throw new Error('Polling failed')
      return { conclusion: 'success' }
    })

    await expect(phase()).rejects.toThrow('Polling failed')

    expect(deleteBranch).toHaveBeenLastCalledWith('test-org', 'admin', 'smoke-test-phase16c-read')
    expect(safeMerge).toHaveBeenCalledTimes(2)
  })
})
