const fs = require('fs')
const vm = require('vm')
const yaml = require('js-yaml')
const Ajv = require('ajv/dist/2020')

const source = fs.readFileSync(require.resolve('../../smoke-test'), 'utf8')
const phaseSource = source.slice(
  source.indexOf('async function phase28RepositoryRoleBypass ()'),
  source.indexOf('\nasync function phase25ArchivedRepositories ()')
)

describe('repository role bypass smoke phase', () => {
  let phase, files, checks, liveIds, merge, deleteBranch, assertions, invalidConclusion, invalidSummary

  beforeEach(() => {
    files = []
    checks = []
    liveIds = { maintain: 2, write: 4, admin: 5, explicit: 4 }
    invalidConclusion = 'failure'
    invalidSummary = name => `${name} cannot bypass a ruleset. Use write, maintain, admin.`
    merge = jest.fn().mockResolvedValue(true)
    deleteBranch = jest.fn()
    assertions = jest.fn(condition => Boolean(condition))
    phase = vm.runInNewContext(`(${phaseSource})`, {
      ORG: 'test-org',
      ADMIN_REPO: 'admin',
      CONFIG_PATH: '.github',
      WEBHOOK_SETTLE_MS: 0,
      logPhase: jest.fn(),
      getDefaultBranch: async () => 'main',
      ensureRepo: jest.fn(),
      deleteBranch,
      createBranch: jest.fn(),
      createOrUpdateFile: async (_org, _repo, _path, content) => { files.push(yaml.load(content)) },
      createPR: async (_org, _repo, title) => ({ number: files.length, head: { sha: title } }),
      sleep: jest.fn(),
      waitForCheckRun: async (_org, _repo, sha) => {
        checks.push(sha)
        const name = sha.match(/reject (.+) bypass/)?.[1]
        return name
          ? { conclusion: invalidConclusion, output: { summary: invalidSummary(name) } }
          : { conclusion: 'success' }
      },
      safeMerge: merge,
      getRepoRuleset: async (_org, _repo, name) => ({ id: name.replace('smoke-role-', '') }),
      getRepoRulesetDetails: async (_org, _repo, id) => ({
        bypass_actors: [{ actor_type: 'RepositoryRole', actor_id: liveIds[id], bypass_mode: 'always' }]
      }),
      poll: async fn => fn(),
      assert: assertions,
      require: name => {
        if (name === 'js-yaml') return yaml
        throw new Error(`Unexpected dependency ${name}`)
      }
    })
  })

  it('checks each named role and explicit id, and never merges invalid configurations', async () => {
    await phase()

    expect(files).toHaveLength(4)
    expect(files[0].rulesets.map(r => r.bypass_actors[0])).toEqual([
      { actor_type: 'RepositoryRole', bypass_mode: 'always', name: 'maintain' },
      { actor_type: 'RepositoryRole', bypass_mode: 'always', name: 'write' },
      { actor_type: 'RepositoryRole', bypass_mode: 'always', name: 'admin' },
      { actor_type: 'RepositoryRole', bypass_mode: 'always', actor_id: 4 }
    ])
    expect(files.slice(1).map(config => config.rulesets.at(-1).bypass_actors[0].name)).toEqual(['read', 'triage', 'Triage'])
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(require('../../schema/dereferenced/repos.json'))
    for (const config of files) {
      expect({ valid: validate(config), errors: validate.errors }).toEqual({ valid: true, errors: null })
    }
    expect(checks).toHaveLength(4)
    expect(merge).toHaveBeenCalledTimes(1)
    expect(assertions.mock.calls.every(([condition]) => condition)).toBe(true)
    expect(deleteBranch).toHaveBeenCalledWith('test-org', 'admin', 'smoke-test-phase28-triage-mixed')
  })

  it.each([['maintain', 4], ['write', 3], ['admin', 2], ['explicit', 5]])(
    'fails when %s is applied with the wrong id',
    async (name, id) => {
      liveIds[name] = id
      await expect(phase()).rejects.toThrow(`${name} bypass actor applied with id`)
    }
  )

  it('does not merge an invalid configuration if its check unexpectedly succeeds', async () => {
    invalidConclusion = 'success'
    await expect(phase()).rejects.toThrow('read fails the dry-run check')
    expect(merge).toHaveBeenCalledTimes(1)
  })

  it('requires an actionable error for invalid roles', async () => {
    invalidSummary = () => 'Unrelated error'
    await expect(phase()).rejects.toThrow('read reports the supported bypass roles')
    expect(merge).toHaveBeenCalledTimes(1)
  })
})
