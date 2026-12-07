const Collaborators = require('../../../../lib/plugins/collaborators')

describe('Collaborators', () => {
  let github

  function configure (config) {
    const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: console.error }
    return new Collaborators(undefined, github, { owner: 'bkeepers', repo: 'test' }, config, log)
  }

  beforeEach(() => {
    github = {
      rest: {
        repos: {
          listInvitations: jest.fn().mockResolvedValue([]),
          deleteInvitation: jest.fn().mockResolvedValue(),
          updateInvitation: jest.fn().mockResolvedValue(),
          listCollaborators: jest.fn().mockResolvedValue([]),
          removeCollaborator: jest.fn().mockResolvedValue(),
          addCollaborator: jest.fn().mockResolvedValue()
        }
      }
    }
  })

  describe('sync', () => {
    it('skips invitations without a login and syncs valid entries', async () => {
      const plugin = configure([
        { username: 'bkeepers', permission: 'admin' },
        { username: 'invited-user', permission: 'push' }
      ])

      github.rest.repos.listCollaborators.mockResolvedValueOnce({
        data: [{ login: 'bkeepers', permissions: { admin: true, push: true, pull: true } }]
      })
      github.rest.repos.listInvitations.mockResolvedValueOnce({
        data: [
          { id: 123, invitee: null, permissions: 'read' },
          { id: 456, invitee: { login: 'Invited-User' }, permissions: 'read' }
        ]
      })

      await plugin.sync()

      expect(github.rest.repos.updateInvitation).toHaveBeenCalledTimes(1)
      expect(github.rest.repos.updateInvitation).toHaveBeenCalledWith({
        owner: 'bkeepers',
        repo: 'test',
        invitation_id: 456,
        permissions: 'write'
      })
      expect(github.rest.repos.addCollaborator).not.toHaveBeenCalled()
      expect(github.rest.repos.removeCollaborator).not.toHaveBeenCalled()
      expect(github.rest.repos.deleteInvitation).not.toHaveBeenCalled()
      expect(plugin.log.warn).toHaveBeenCalledTimes(1)
      expect(plugin.log.warn).toHaveBeenCalledWith('Skipping invitation 123 for bkeepers/test: missing invitee login')
    })

    it('syncs collaborators', () => {
      const plugin = configure([
        { username: 'bkeepers', permission: 'admin' },
        { username: 'added-user', permission: 'push' },
        { username: 'updated-permission', permission: 'push' },
        { username: 'DIFFERENTcase', permission: 'push' }
      ])

      github.rest.repos.listCollaborators.mockResolvedValueOnce({
        data: [
          { login: 'bkeepers', permissions: { admin: true, push: true, pull: true } },
          { login: 'updated-permission', permissions: { admin: false, push: false, pull: true } },
          { login: 'removed-user', permissions: { admin: false, push: true, pull: true } },
          { login: 'differentCase', permissions: { admin: false, push: true, pull: true } }
        ]
      })

      return plugin.sync().then(() => {
        expect(github.rest.repos.addCollaborator).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          username: 'added-user',
          permission: 'push'
        })

        expect(github.rest.repos.addCollaborator).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          username: 'updated-permission',
          permission: 'push'
        })

        expect(github.rest.repos.addCollaborator).toHaveBeenCalledTimes(2)

        expect(github.rest.repos.removeCollaborator).toHaveBeenCalledWith({
          owner: 'bkeepers',
          repo: 'test',
          username: 'removed-user'
        })

        expect(github.rest.repos.removeCollaborator).toHaveBeenCalledTimes(1)
      })
    })
  })
})
