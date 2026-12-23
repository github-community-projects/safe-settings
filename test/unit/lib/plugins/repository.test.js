const Repository = require('../../../../lib/plugins/repository')
const env = require('../../../../lib/env')

describe('Repository', () => {
  const github = {
    rest: {
      repos: {
        get: jest.fn().mockResolvedValue({
          data: {
            topics: []
          }
        }),
        getBranch: jest.fn().mockResolvedValue({ data: { name: 'main', commit: { sha: 'abc123' } } }),
        update: jest.fn().mockResolvedValue(),
        renameBranch: jest.fn().mockResolvedValue(),
        getBranchProtection: jest.fn(),
        deleteBranchProtection: jest.fn().mockResolvedValue(),
        replaceAllTopics: jest.fn().mockResolvedValue()
      },
      git: {
        createRef: jest.fn().mockResolvedValue(),
        getRef: jest.fn()
      }
    },
    graphql: jest.fn().mockResolvedValue({})
  }
  const log = jest.fn()
  log.debug = jest.fn()
  log.error = jest.fn()
  log.info = jest.fn()

  function configure (config) {
    const nop = false
    const errors = []
    return new Repository(nop, github, { owner: 'bkeepers', repo: 'test' }, config, 1, log, errors)
  }

  describe('sync', () => {
    beforeEach(() => {
      jest.clearAllMocks()
    })

    it('syncs repository settings', () => {
      const plugin = configure({
        name: 'test',
        description: 'Hello World!',
        topics: []
      })
      return plugin.sync().then(() => {
        expect(github.rest.repos.update).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          name: 'test',
          description: 'Hello World!',
          mediaType: { previews: ['nebula-preview'] }
        })
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Applying repository settings changes to bkeepers/test'))
      })
    })

    it('does not update a repository whose only difference is has_downloads', () => {
      // GitHub retired repository Downloads and always returns has_downloads: false,
      // so a config asking for true never matches.
      github.rest.repos.get.mockResolvedValueOnce({
        data: { name: 'test', has_downloads: false, topics: [] }
      })
      const plugin = configure({
        name: 'test',
        has_downloads: true
      })
      return plugin.sync().then(() => {
        expect(github.rest.repos.update).not.toHaveBeenCalled()
      })
    })

    it('handles renames', () => {
      const plugin = configure({
        name: 'new-name'
      })
      return plugin.sync().then(() => {
        expect(github.rest.repos.update).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          name: 'new-name',
          mediaType: { previews: ['nebula-preview'] }
        })
      })
    })

    it('syncs topics', () => {
      const plugin = configure({
        topics: ['foo', 'bar']
      })

      return plugin.sync().then(() => {
        expect(github.rest.repos.replaceAllTopics).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          names: ['foo', 'bar'],
          mediaType: {
            previews: ['mercy']
          }
        })
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Applying topic changes to bkeepers/test'))
      })
    })

    it('applies security_and_analysis when it is the only setting that differs', () => {
      github.rest.repos.get.mockResolvedValueOnce({
        data: {
          name: 'test',
          topics: [],
          security_and_analysis: {
            secret_scanning: { status: 'enabled' },
            code_security: { status: 'disabled' }
          }
        }
      })
      const plugin = configure({
        name: 'test',
        security_and_analysis: {
          secret_scanning: { status: 'enabled' },
          code_security: { status: 'enabled' }
        }
      })
      return plugin.sync().then(() => {
        expect(github.rest.repos.update).toHaveBeenCalledWith(expect.objectContaining({
          owner: 'bkeepers',
          repo: 'test',
          security_and_analysis: {
            secret_scanning: { status: 'enabled' },
            code_security: { status: 'enabled' }
          }
        }))
      })
    })

    it('does not update when security_and_analysis matches and GitHub returns extra features', () => {
      github.rest.repos.get.mockResolvedValueOnce({
        data: {
          name: 'test',
          topics: [],
          security_and_analysis: {
            secret_scanning: { status: 'enabled' },
            secret_scanning_push_protection: { status: 'enabled' },
            dependabot_security_updates: { status: 'enabled' }
          }
        }
      })
      const plugin = configure({
        name: 'test',
        security_and_analysis: {
          secret_scanning: { status: 'enabled' },
          secret_scanning_push_protection: { status: 'enabled' }
        }
      })
      return plugin.sync().then(() => {
        expect(github.rest.repos.update).not.toHaveBeenCalled()
      })
    })
  })

  describe('default_branch reconciliation', () => {
    const originalFlag = env.CREATE_DEFAULT_BRANCH

    beforeEach(() => {
      jest.clearAllMocks()
      github.rest.repos.get.mockResolvedValue({
        data: {
          name: 'test',
          node_id: 'R_test',
          default_branch: 'master',
          topics: []
        }
      })
    })

    afterEach(() => {
      env.CREATE_DEFAULT_BRANCH = originalFlag
    })

    describe('when CREATE_DEFAULT_BRANCH is disabled (default)', () => {
      beforeEach(() => {
        env.CREATE_DEFAULT_BRANCH = false
      })

      const notFound = Object.assign(new Error('Not Found'), { status: 404 })
      const leftoverBranch = (oldSha, { isProtected = true } = {}) => {
        github.rest.git.getRef.mockReset().mockImplementation(({ ref }) => {
          const sha = ref === 'heads/master' ? oldSha : 'abc123'
          return sha ? Promise.resolve({ data: { object: { sha } } }) : Promise.reject(notFound)
        })
        github.rest.repos.getBranchProtection.mockReset().mockImplementation(() => isProtected
          ? Promise.resolve({ data: {} })
          : Promise.reject(notFound))
      }

      beforeEach(() => {
        github.rest.repos.deleteBranchProtection.mockReset().mockResolvedValue()
        github.graphql.mockReset().mockResolvedValue({})
        leftoverBranch(undefined)
      })

      it('renames the current default branch when the configured branch is missing', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        const plugin = configure({ default_branch: 'main' })
        return plugin.sync().then(() => {
          expect(github.rest.repos.renameBranch).toHaveBeenCalledWith({
            owner: 'bkeepers',
            repo: 'test',
            branch: 'master',
            new_name: 'main'
          })
          expect(github.rest.git.createRef).not.toHaveBeenCalled()
          expect(github.graphql).not.toHaveBeenCalled()
        })
      })

      it('deletes a protected old default branch that the rename left behind', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('abc123')
        return configure({ default_branch: 'main' }).sync().then(() => {
          expect(github.rest.repos.deleteBranchProtection).toHaveBeenCalledWith({ owner: 'bkeepers', repo: 'test', branch: 'master' })
          expect(github.graphql).toHaveBeenCalledWith(expect.stringContaining('updateRefs'), { repositoryId: 'R_test', name: 'refs/heads/master', beforeOid: 'abc123' })
          expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('left behind'))
        })
      })

      it('leaves an unprotected old default branch for the GitHub rename to remove', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('abc123', { isProtected: false })
        return configure({ default_branch: 'main' }).sync().then(() => {
          expect(github.graphql).not.toHaveBeenCalled()
        })
      })

      it('keeps an old default branch that no longer points at the new branch', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('def456')
        return configure({ default_branch: 'main' }).sync().then(() => {
          expect(github.rest.repos.deleteBranchProtection).not.toHaveBeenCalled()
          expect(github.graphql).not.toHaveBeenCalled()
        })
      })

      it('reports an old default branch it unprotected but could not delete, and applies the other settings', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('abc123')
        github.graphql.mockRejectedValueOnce(new Error('Expected master to point at abc123'))
        return configure({ default_branch: 'main', description: 'Renamed' }).sync().then(() => {
          expect(github.rest.repos.update).toHaveBeenCalledWith(expect.objectContaining({ description: 'Renamed' }))
          expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Branch master was left behind after renaming it to main, and may no longer be protected'))
        })
      })

      it('does not report an old default branch that GitHub\'s rename removed while it was being deleted', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('abc123')
        github.graphql.mockImplementationOnce(() => {
          leftoverBranch(undefined)
          return Promise.reject(new Error('Branch refs/heads/master is protected'))
        })
        return configure({ default_branch: 'main' }).sync().then(() => {
          expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('left behind'))
          expect(log.info).toHaveBeenCalledWith('GitHub\'s rename removed master')
        })
      })

      it('reports an old default branch it could not unprotect, and keeps it', () => {
        github.rest.repos.getBranch.mockRejectedValueOnce({ status: 404 })
        leftoverBranch('abc123')
        github.rest.repos.deleteBranchProtection.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
        return configure({ default_branch: 'main' }).sync().then(() => {
          expect(github.graphql).not.toHaveBeenCalled()
          expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Branch master may have been left behind after renaming it to main'))
        })
      })
    })

    describe('when CREATE_DEFAULT_BRANCH is enabled', () => {
      beforeEach(() => {
        env.CREATE_DEFAULT_BRANCH = true
      })

      it('creates the branch off the current default and promotes it without renaming', () => {
        // First getBranch call (for the configured branch) 404s; the second
        // (for the current default) returns its SHA.
        github.rest.repos.getBranch
          .mockRejectedValueOnce({ status: 404 })
          .mockResolvedValueOnce({ data: { name: 'master', commit: { sha: 'deadbeef' } } })
        const plugin = configure({ default_branch: 'main' })
        return plugin.sync().then(() => {
          expect(github.rest.git.createRef).toHaveBeenCalledWith({
            owner: 'bkeepers',
            repo: 'test',
            ref: 'refs/heads/main',
            sha: 'deadbeef'
          })
          expect(github.rest.repos.update).toHaveBeenCalledWith({
            owner: 'bkeepers',
            repo: 'test',
            default_branch: 'main'
          })
          expect(github.rest.repos.renameBranch).not.toHaveBeenCalled()
        })
      })

      it('only sets the default branch when the configured branch already exists', () => {
        github.rest.repos.getBranch.mockResolvedValueOnce({ data: { name: 'main', commit: { sha: 'abc123' } } })
        const plugin = configure({ default_branch: 'main' })
        return plugin.sync().then(() => {
          expect(github.rest.git.createRef).not.toHaveBeenCalled()
          expect(github.rest.repos.renameBranch).not.toHaveBeenCalled()
          expect(github.rest.repos.update).toHaveBeenCalledWith({
            owner: 'bkeepers',
            repo: 'test',
            default_branch: 'main'
          })
        })
      })

      it('propagates errors when branch creation fails instead of swallowing them', () => {
        github.rest.git.createRef.mockRejectedValueOnce({ status: 422, message: 'boom' })
        const errors = []
        const plugin = new Repository(false, github, { owner: 'bkeepers', repo: 'test' }, { default_branch: 'main' }, 1, log, errors)
        const resArray = []
        return expect(plugin.createDefaultBranch('master', 'main', resArray)).rejects.toEqual({ status: 422, message: 'boom' }).then(() => {
          // The failure is recorded rather than silently swallowed, and the
          // default branch is never updated when branch creation fails.
          expect(errors).toHaveLength(1)
          expect(github.rest.repos.update).not.toHaveBeenCalled()
        })
      })
    })
  })

  describe('default branch creation failures', () => {
    const originalFlag = env.CREATE_DEFAULT_BRANCH
    let client

    function withEndpoint (name) {
      return Object.assign(jest.fn().mockResolvedValue({}), {
        endpoint: jest.fn(params => ({ url: `/${name}`, body: params }))
      })
    }

    function branch (name, sha) {
      return { data: { name, commit: { sha } } }
    }

    beforeEach(() => {
      jest.clearAllMocks()
      env.CREATE_DEFAULT_BRANCH = true
      client = {
        rest: {
          repos: {
            // An empty repo still reports a default branch, but the branch itself 404s.
            get: jest.fn().mockResolvedValue({
              data: { name: 'test', default_branch: 'main', topics: [], owner: { login: 'bkeepers' } }
            }),
            getBranch: jest.fn().mockRejectedValue({ status: 404 }),
            update: withEndpoint('update'),
            createInOrg: withEndpoint('createInOrg'),
            replaceAllTopics: withEndpoint('replaceAllTopics')
          },
          git: {
            createRef: withEndpoint('createRef')
          }
        }
      }
    })

    afterEach(() => {
      env.CREATE_DEFAULT_BRANCH = originalFlag
    })

    function build (nop, config, errors = []) {
      return new Repository(nop, client, { owner: 'bkeepers', repo: 'test' }, config, 1, log, errors)
    }

    it('reports an ERROR in NOP mode when the repo is empty instead of rejecting unhandled', async () => {
      const errors = []
      const plugin = build(true, { default_branch: 'develop', force_create: true }, errors)

      const res = await plugin.sync()

      expect(res).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'ERROR', plugin: 'Repository' })]))
      expect(errors.map(e => e.msg)).toEqual(expect.arrayContaining([
        expect.stringContaining('Error creating default branch develop from main')
      ]))
      expect(client.rest.repos.createInOrg).not.toHaveBeenCalled()
    })

    it('includes the default branch NOP commands that resolve after sync() starts', async () => {
      client.rest.repos.getBranch
        .mockRejectedValueOnce({ status: 404 })
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(branch('main', 'deadbeef')), 10)))
      const plugin = build(true, { default_branch: 'develop' })

      const res = await plugin.sync()

      const msgs = res.map(r => r.action.msg)
      expect(msgs).toContain('Create default branch develop from main')
      expect(msgs).toContain('Set default branch to develop')
    })

    it('does not try to create an existing empty repo in apply mode', async () => {
      const errors = []
      const plugin = build(false, { default_branch: 'develop', force_create: true }, errors)

      await plugin.sync()

      expect(client.rest.repos.createInOrg).not.toHaveBeenCalled()
      expect(client.rest.git.createRef).not.toHaveBeenCalled()
      expect(errors.length).toBeGreaterThan(0)
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error creating default branch develop from main'))
    })

    it('still plans a single repo creation when the repo is missing', async () => {
      client.rest.repos.get.mockRejectedValue({ status: 404 })
      const plugin = build(true, { default_branch: 'develop', force_create: true })

      const res = await plugin.sync()

      expect(res).toHaveLength(1)
      expect(res[0].action.msg).toBe('Create Repo')
    })
  })
})
